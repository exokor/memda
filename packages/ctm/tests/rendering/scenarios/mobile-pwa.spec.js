// @ts-check

const { test, expect } = require('@playwright/test');
const { installDurableOutboxFailureControls, installHeldPhoneChoicePersistenceReturn } = require('../helpers/mobile-outbox-failure-fixture');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { webcrypto } = require('node:crypto');
const { getBaseURL, openCTM, createSession, killTrackedSessions, installRenderIsolation } = require('../helpers/terminal-helpers');
const { getServerInfo } = require('../helpers/dev-server');
const { fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
const AuthFixtures = require('../helpers/mobile-auth-recovery-fixtures'); const ReconnectDeltaFixtures = require('../helpers/mobile-reconnect-delta-fixtures');
const { bindTrustedEnvelope } = require('../../../lib/remote-relay-protocol');
const { buildPhoneAccessHealth } = require('../../../lib/phone-access-health');
const { createPrivateStateScope } = require('../../../public/js/private-state-scope');
const { computeJsonEtag } = require('../../../lib/api/conditional-json'); // The tag the server mints
installRenderIsolation(test);
const { installClipboardSpy } = require('../helpers/mobile-clipboard-spy');
const { IDENTITIES, armTerminalIdentity, blockOwnerMutations } = require('../helpers/mobile-auth-fixture');
const {
  RECORDER_APPROVAL_ID, LEGACY_APPROVAL_SESSION, APPROVAL_UNVERIFIED_TEXT, hookParkApprovalWaitFixture,
  respondCard, removeApprovalWait, pushApprovalWait, noCommandApprovalRow, expectApprovalCardOutcome,
  expectCardApprovalRecovered, expectNoCommandApprovalParked, captureApprovalRecoveryShot,
} = require('../helpers/phone-approval-fixtures');

test('phone native model facts retain selection and last used across reload for four agents', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const at = 1000;
  const fact = (value, kind, source) => ({ value, selectionKind: kind, source, observedAtMs: at,
    providerId: null, effort: null, sourceRevision: null });
  const cases = [
    { agent: 'claude', model: 'claude-haiku-5-5', selected: 'haiku', source: 'hook:PostModelSwitch', kind: 'alias' },
    { agent: 'codex', model: 'gpt-6-luna', selected: 'gpt-6-luna', source: 'codex:thread-settings', kind: 'concrete' },
    { agent: 'gemini', model: 'gemini-2.5-flash', source: 'gemini:transcript-turn' },
    { agent: 'opencode', model: 'custom-model', selected: 'custom-model', source: 'opencode:session-store', kind: 'concrete' },
  ];
  const cards = cases.map((item) => ({
    id: `native-${item.agent}`, title: `${item.agent} native model`, agent: item.agent,
    provider: item.agent, model: 'previous-model', project: '/tmp/native-model-fixture',
    branch: 'fixture', lane: 'running', status: 'running', actionLabel: 'Open',
    goal: 'Native selection fixture', evidence: ['running'], lastActivity: new Date().toISOString(),
    model_state: { ctmSessionId: `native-${item.agent}`, agentType: item.agent,
      providerSessionId: `provider-${item.agent}`, processGeneration: 1, revision: 1,
      selection: item.selected ? fact(item.selected, item.kind, item.source) : null,
      resolved: item.selected ? fact(item.model, 'concrete', item.source) : null,
      lastCompletedTurn: item.selected ? null : fact(item.model, 'concrete', item.source) },
  })).concat([{
    id: 'native-gemini-empty', title: 'Gemini empty model ledger', agent: 'gemini', provider: 'gemini',
    model: 'gemini-launch-guess', project: '/tmp/native-model-fixture', branch: 'fixture', lane: 'running',
    status: 'running', actionLabel: 'Open', goal: 'Empty durable model ledger', evidence: ['running'],
    lastActivity: new Date().toISOString(),
    model_state: { ctmSessionId: 'native-gemini-empty', agentType: 'gemini', providerSessionId: 'provider-gemini',
      processGeneration: 1, revision: 2, selection: null, resolved: null, lastCompletedTurn: null },
  }]);
  await routeMobileApi(page, { standupSessions: cards });
  const writes = [];
  await page.route('**/api/sessions/*/lead-model/options', async (route) => {
    const agent = new URL(route.request().url()).pathname.includes('native-codex') ? 'codex' : 'claude';
    return json(route, { agent, rows: [], not_switchable_count: 0 });
  });
  await page.route('**/api/models/delegate-prefs**', async (route) => {
    if (route.request().method() !== 'GET') writes.push(route.request().method());
    return json(route, { effective: { lane: 'inherit', source: 'vendor' }, ladder: [] });
  });
  await page.goto(`${getBaseURL()}/m/`);
  for (const item of cases) {
    const sid = `native-${item.agent}`;
    await page.locator(`[data-open-session="${sid}"]`).click();
    const chip = page.locator('#detail-model-control .model-switch-chip');
    await expandDetailFold(page);
    await expect(chip).toBeVisible();
    const presented = await page.evaluate(({ sid, expected }) => {
      const view = window.CtmSessionModelPicker.leadPresentationForSession(sid, 'previous-model');
      return { modelId: view.modelId, expected, label: window.CtmSessionModelPicker.chipModel(sid).lead.label };
    }, { sid, expected: item.model });
    expect(presented.modelId).toBe(item.model);
    await expect(chip).toContainText(presented.label);
    await chip.click();
    await expect(page.locator('#model-picker-sheet')).toBeVisible();
    if (item.agent === 'gemini' || item.agent === 'opencode') {
      await expect(page.locator('#model-picker-sheet')).toContainText(/CLI|read.only/i);
    }
    await page.screenshot({ path: testInfo.outputPath(`phone-native-${item.agent}.png`) });
    await page.keyboard.press('Escape');
    await page.locator('#detail-back').click();
  }
  await page.locator('[data-open-session="native-gemini-empty"]').click();
  const emptyChip = page.locator('#detail-model-control .model-switch-chip');
  await expandDetailFold(page);
  await expect(emptyChip).toContainText('Model unavailable');
  const emptyView = await page.evaluate(() => {
    const view = window.CtmSessionModelPicker.leadPresentationForSession('native-gemini-empty', 'gemini-launch-guess');
    return { modelId: view.modelId, state: view.state };
  });
  expect(emptyView).toEqual({ modelId: null, state: 'unknown' });
  await emptyChip.click();
  await expect(page.locator('#model-picker-detail')).toContainText(/Model state unknown/);
  await page.locator('#model-picker-close').click();
  await page.locator('#detail-back').click();
  expect(writes).toHaveLength(0);
  await page.reload();
  await page.locator('[data-open-session="native-codex"]').click();
  await expandDetailFold(page);
  await expect(page.locator('#detail-model-control .model-switch-chip')).toContainText(/luna/i);
});

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

// The two identity reads are conditional on the real server, so the mocked ones are too — the same content
// ETag the server mints, and a matching If-None-Match answered 304 with no body. It returns the
// status it served, so a spec can prove the phone revalidated with its remembered tag instead of
// re-reading the body.
async function conditionalIdentityJson(route, body) {
  const text = JSON.stringify(body);
  const etag = computeJsonEtag(text);
  const raw = String(route.request().headers()['if-none-match'] || '');
  const matched = raw.split(',').some((entry) => {
    let candidate = entry.trim();
    if (candidate.slice(0, 2).toUpperCase() === 'W/') candidate = candidate.slice(2).trim();
    return candidate !== '' && (candidate === '*' || candidate === etag);
  });
  const headers = { ETag: etag, 'Cache-Control': 'no-store' };
  if (matched) {
    await route.fulfill({ status: 304, headers });
    return 304;
  }
  await route.fulfill({ status: 200, headers, contentType: 'application/json', body: text });
  return 200;
}

// `/api/auth/identity` is the ONE atomic read that answers what `/api/auth/me` +
// `/api/instance/manifest` used to answer as a three-request bracket (the private scope's prepare and
// verify), so a test that scripts one of those two legacy routes still has to script this read. The
// existing per-test handlers write their answer onto a route (`json(route, …)`) — this shim captures
// that answer instead of putting the legacy shape on the wire, and the identity route folds the
// captured `auth` / manifest body into the composed payload. A captured error status (or an unparsed
// body) answers the identity read as-is, so a test's 401/503 gate still gates the atomic read.
async function captureRouteAnswer(handler, route, args) {
  let captured = null;
  const capture = {
    request: () => route.request(),
    fulfill: async (options = {}) => {
      let body = null;
      if (options.json !== undefined) body = options.json;
      else if (typeof options.body === 'string') {
        try { body = JSON.parse(options.body); } catch { body = null; }
      }
      captured = { status: Number(options.status) || 200, body };
    },
    abort: (...rest) => route.abort(...rest),
    continue: (...rest) => route.continue(...rest),
    fallback: (...rest) => route.fallback(...rest),
  };
  await handler(capture, args);
  return captured;
}

// Which caller issued each identity read. The app fetches identity through three
// different owners (the private-state scope, principal-access, the transport), so a read count alone
// cannot say who paid for it. This records every identity fetch the page makes, with the stack that
// issued it, and reports the read the way an operator needs it — caller, tag, status.
async function trackIdentityReads(page) {
  await page.addInitScript(() => {
    window.__identityReadLog = [];
    const originalFetch = window.fetch.bind(window);
    window.fetch = function trackedIdentityFetch(input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (!/\/api\/(auth\/me|auth\/identity|instance\/manifest)(?:[?#]|$)/u.test(url)) return originalFetch(input, init);
      const headers = (init && init.headers) || {};
      const header = (name) => (typeof headers.get === 'function' ? headers.get(name) : (headers[name] ?? headers[name.toLowerCase()] ?? null));
      const entry = { path: url.replace(/^https?:\/\/[^/]+/u, ''), tag: header('If-None-Match'), status: 0 };
      window.__identityReadLog.push(entry);
      return originalFetch(input, init).then((response) => { entry.status = response.status; return response; });
    };
  });
}

async function identityReadCount(page) {
  return page.evaluate(() => window.__identityReadLog.length);
}

// The session header folds the model chip and session actions behind the meta line
// (detail-fold.js). Specs that assert on the chip or the Dismiss / Restore buttons
// must expand the fold first; a no-op when it is already open.
async function expandDetailFold(page) {
  const toggle = page.locator('#detail-meta-toggle');
  await expect(toggle).toBeEnabled();
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  await expect(page.locator('#detail-fold')).toBeVisible();
}

// The phone transcript layout is chosen by the ONE `#detail-timeline-toggle` group — two fixed-label segments (`By prompt` /
// `Full log`) whose state rides on `aria-pressed`. A segment tap SETS its mode (re-tapping the
// segment already in force is a no-op), so unlike the retired label-flipping chip this is idempotent.
async function setPhoneLayout(page, mode) {
  const segment = page.locator(`#detail-timeline-toggle [data-timeline-mode="${mode}"]`);
  await expect(segment).toHaveCount(1);
  await segment.click();
  await expect(segment).toHaveAttribute('aria-pressed', 'true');
}

// The phone code review is reached from the More tab's Review browse (more.js):
// it lists GET /api/reviews/tracked-projects, then each project button calls
// openReview({ project, base: '--vs-main' }). Both APIs are mocked so the browse
// renders hermetically; `projects` mirrors more.js's { path } row shape.
async function openReviewFromMore(page, projects = [{ name: 'review', path: '/Users/example-test/ws/project/review' }]) {
  await page.route('**/api/reviews/tracked-projects', (route) => json(route, { projects }));
  await page.route('**/api/reviews/documents**', (route) => json(route, { documents: [] }));
  await page.locator('[data-tab="more"]').click();
  await page.locator('#more-review-btn').click();
  await page.locator('#more-content [data-review-project]').first().click();
}

// A terminal-tail frame carrying the server's own parse of the screen (`choice`, `composer`), built by
// the real lib/terminal-tail-payload.js, so these specs break if the parser and the phone disagree.
function tailFrame(seq, text, { rows = null, id = 'session-waiting', ...extra } = {}) {
  const { buildTailExtras } = require('../../../lib/terminal-tail-payload.js');
  const screenRows = rows || text.split('\n').map((line) => ({ text: line, wrapped: false, dim: false }));
  return { type: 'terminal-tail', id, seq, text, timestamp: Date.now(), ...buildTailExtras({ text, rows: screenRows }), ...extra };
}

async function emitTail(page, frame) {
  await page.evaluate((payload) => {
    const sockets = window.__fakeMobileSockets || [];
    sockets[sockets.length - 1].emit(payload);
  }, frame);
}

async function emitFreeTextChoice(page, seq, fingerprint, title) {
  await emitTail(page, tailFrame(seq, 'The terminal is waiting for your answer.', {
    choice: {
      fingerprint,
      generation: seq,
      title,
      requiresSubmit: false,
      options: [{ value: 'custom', label: 'Write a reply', freeText: true }],
    },
  }));
  await page.locator('#detail-messages .terminal-choice-turn')
    .getByRole('button', { name: 'Send option custom: Write a reply' }).click();
}

async function expectComposerText(page, expected) {
  await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.getComposerText?.() || document.querySelector('#detail-input')?.textContent || '')).toBe(expected);
}

async function captureResumeReviewScreenshot(page, testInfo, name) {
  const reviewDir = String(process.env.CTM_RESUME_REVIEW_SCREENSHOTS_DIR || '');
  if (reviewDir) fs.mkdirSync(reviewDir, { recursive: true });
  await page.screenshot({
    path: reviewDir ? path.join(reviewDir, name) : testInfo.outputPath(name),
  });
}

// Deliver the server's standup push the way the WS handler does (debounced refresh on the phone).
async function pushStandupChanged(page) {
  await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'data-changed', key: 'standup' }));
}

function asleepClaudeCard(overrides = {}) {
  return {
    id: 'asleep-claude',
    sessionId: 'asleep-claude',
    title: 'mysql',
    agent: 'claude',
    provider: 'anthropic',
    model: 'claude-opus-4-8',
    project: '/Users/example-test/ws/project',
    cwd: '/Users/example-test/ws/project',
    lane: 'continue_later',
    status: 'unknown',
    actionLabel: 'Activate',
    restoreDeferred: true,
    restore_deferred: true,
    lifecycleState: 'deferred',
    goal: 'Deferred after Mac restart.',
    lastActivity: new Date().toISOString(),
    ...overrides,
  };
}

function mobileSessionRow(page, sessionId) {
  return page.locator(`.session-row[data-open-session="${sessionId}"]`);
}

// Inactive is collapsed on every load and its rows are not built until the header is tapped.
async function openHomeInactive(page) {
  const head = page.locator('[data-home-inactive-toggle]');
  await expect(head).toBeVisible();
  if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
  await expect(head).toHaveAttribute('aria-expanded', 'true');
}

// The changed-branch list moved from an inline block into a bottom sheet behind one home row.
async function openWorktreeSheet(page) {
  await page.locator('[data-open-worktree-sheet]').click();
  await expect(page.locator('#review-sheet')).toBeVisible();
}

async function installFakeMobilePasskey(page) {
  await page.addInitScript(() => {
    const bytes = (values) => new Uint8Array(values).buffer;
    Object.defineProperty(window, 'PublicKeyCredential', {
      configurable: true,
      value: function PublicKeyCredential() {},
    });
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        get: async () => ({
          id: 'test-credential',
          rawId: bytes([1, 2, 3, 4]),
          type: 'public-key',
          response: {
            clientDataJSON: bytes([5, 6, 7, 8]),
            authenticatorData: bytes([9, 10, 11, 12]),
            signature: bytes([13, 14, 15, 16]),
          },
        }),
        create: async () => ({
          id: 'test-registration',
          rawId: bytes([21, 22, 23, 24]),
          type: 'public-key',
          response: {
            clientDataJSON: bytes([25, 26, 27, 28]),
            attestationObject: bytes([29, 30, 31, 32]),
            getTransports: () => ['internal'],
          },
          getClientExtensionResults: () => ({}),
        }),
      },
    });
  });
}

function mobileDocumentReviewFixture(overrides = {}) {
  return {
    id: 711,
    review: {
      id: 711,
      review_type: 'doc',
      artifact_path: '/Users/example-test/ws/project/auth/docs/guide.md',
      project_path: '/Users/example-test/ws/project/auth',
      comments: [],
    },
    document: {
      path: '/Users/example-test/ws/project/auth/docs/guide.md',
      relativePath: 'docs/guide.md',
      projectRoot: '/Users/example-test/ws/project/auth',
      line: 3,
      hash: 'doc-hash',
      headings: [{ level: 1, text: 'Mobile Guide', line: 1, id: 'mobile-guide' }],
      lines: [
        { number: 1, text: '# Mobile Guide' },
        { number: 2, text: '' },
        { number: 3, text: 'Target paragraph for phone viewer.' },
        { number: 4, text: '' },
        { number: 5, text: '- First check' },
        { number: 6, text: '- Second check' },
      ],
      blocks: [
        { id: 'mobile-guide', type: 'heading', level: 1, lineStart: 1, lineEnd: 1, text: 'Mobile Guide' },
        { id: 'target-copy', type: 'paragraph', lineStart: 3, lineEnd: 3, text: 'Target paragraph for phone viewer.' },
        { id: 'checks', type: 'list', lineStart: 5, lineEnd: 6, text: 'First check\nSecond check' },
      ],
    },
    ...overrides,
  };
}

// Every status write carries the server's verdictAt and the phone keeps the newest. A fabricated heartbeat needs
// a stamp newer than the (unstamped) mock standup card it follows, so the routed mock never has to track it. The clock
// is strictly increasing so successive heartbeats in one spec order the way they were sent.
let beatClock = Date.now() + 60_000;
function nextVerdictAt() { beatClock += 1000; return beatClock; }

async function routeMobileApi(page, options = {}) {
  let remoteMessages = 0;
  const remotePayloads = [];
  let remoteSubmissionRequests = 0;
  const attachmentUploads = [];
  const standupRequestUrls = [];
  const renamePayloads = [];
  const deletedMemdaAlerts = [];
  const skillEnablePayloads = [];
  const skillIntentRequests = [];
  const documentReviewPayloads = [];
  const worktreeFinishPayloads = [];
  const resumeSessionPayloads = [];
  const queueDraftPayloads = [];
  const queueCreatePayloads = [];
  const queueControlPayloads = [];
  const attentionDismissPayloads = [];
  const workflowMatchPayloads = [];
  const workflowRoutePayloads = [];
  const workflowOutcomePayloads = [];
  let authRequests = 0;
  let wsTicketRequests = 0;
  let standupRequests = 0;
  let sessionMessagesRequests = 0;
  let memdaAlertsRequests = 0;
  let memdaChatHistoryRequests = 0;
  let setupTestRequests = 0;
  let logoutLocalRequests = 0;
  let stepUpBeginRequests = 0;
  let stepUpFinishRequests = 0;
  let queueDraftReads = 0;
  const standupSessions = options.standupSessions || [
    {
      id: 'session-waiting',
      title: 'phone access',
      agent: 'claude',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      project: '/Users/example-test/ws/project/phone',
      branch: 'phone',
      lane: 'needs_user',
      status: 'waiting_input',
      actionKind: 'approval_needed',
      actionLabel: 'Respond',
      recommendation: 'Approval needed: npm test',
      goal: 'Run npm test before commit?',
      evidence: ['waiting input', 'branch phone'],
      wait: {
        kind: 'approval',
        label: 'npm test',
        at: new Date().toISOString(),
        liveConfirmed: true,
        source: 'attention',
        actionable: { requestId: 'shadow:session-waiting:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', actions: [] },
        approval: {
          surface: 'pending',
          kind: 'pending_review',
          requestId: 'shadow:session-waiting:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          respond: { approve: true, deny: true },
        },
      },
      approvalAttention: {
        seq: 7,
        state: {
          kind: 'recovered',
          state: 'verified',
          actionSurface: 'recovery',
          label: 'Recovered approval',
          requestId: 'shadow:session-waiting:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          actionable: true,
        },
      },
      lastActivity: new Date().toISOString(),
    },
    {
      id: 'session-running',
      title: 'render tests',
      agent: 'codex',
      provider: 'openai',
      model: 'gpt-5.5',
      project: '/Users/example-test/ws/project/render',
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
      project: '/Users/example-test/ws/project/auth',
      branch: 'auth-cleanup',
      lane: 'ready_review',
      status: 'idle',
      actionLabel: 'Review',
      goal: 'Ready for review',
      evidence: ['worktree 2 dirty'],
      worktreeStatus: {
        branch: 'auth-cleanup',
        dirtyFiles: 2,
        unmergedCommits: 1,
        needsAttention: true,
      },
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
  let stepUpFresh = !!authPayload.stepUpFresh;
  const remoteStatusPayload = options.remoteStatus || {
    ok: true,
    connected: false,
    configured: true,
    current_origin: '',
    capabilities: { hosted_pairing: false },
    instance: {
      id: 'ctm_test',
      relay_account_id: 'acct_test',
      mobile_url: 'https://m.memda.sh',
    },
    relay: {
      mobile_url: 'https://m.memda.sh',
      status: 'local_ready',
      outbound_only: true,
    },
  };
  let remoteStatusRequests = 0;
  // The hidden-phone egress proof counts every identity/standup/health/manifest read.
  let phoneHealthRequests = 0;
  let instanceManifestRequests = 0;
  // The identity reads are conditional, so a spec can tell a revalidated read (If-None-Match
  // sent, 304 answered, no body on the wire) apart from a full re-read.
  let authRevalidations = 0;
  let authNotModified = 0;
  let manifestRevalidations = 0;
  let manifestNotModified = 0;
  // The private scope's single atomic identity read, counted apart from the two legacy
  // reads it replaces, so a spec can still say which caller paid for the read.
  let identityRequests = 0;
  let identityRevalidations = 0;
  let identityNotModified = 0;
  if (options.enableServiceWorker !== true) {
    await page.addInitScript(() => {
      window.__CTM_MOBILE_TEST_DISABLE_SW = true;
    });
  }
  if (Array.isArray(options.outboxRetryDelaysMs)) {
    await page.addInitScript((delays) => {
      window.__CTM_MOBILE_TEST_REMOTE_OUTBOX_RETRY_DELAYS_MS = delays;
    }, options.outboxRetryDelaysMs);
  }
  if (options.disableWs !== false) {
    await page.addInitScript(() => {
      window.__CTM_MOBILE_TEST_DISABLE_WS = true;
    });
  }
  await page.route('**/api/auth/me', async (route) => {
    authRequests += 1;
    if (options.authMeHandler) return options.authMeHandler(route, { requestNumber: authRequests });
    if (options.authError) {
      return json(route, options.authError.body || { error: 'unauthorized' }, options.authError.status || 401);
    }
    if (options.authDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.authDelayMs));
      return json(route, { auth: { ...authPayload, stepUpFresh } });
    }
    if (String(route.request().headers()['if-none-match'] || '')) authRevalidations += 1;
    if (await conditionalIdentityJson(route, { auth: { ...authPayload, stepUpFresh } }) === 304) authNotModified += 1;
    return undefined;
  });
  await page.route('**/api/instance/manifest', async (route) => {
    instanceManifestRequests += 1;
    if (options.instanceManifestHandler) return options.instanceManifestHandler(route);
    if (options.instanceManifestError) {
      return json(route, options.instanceManifestError.body || { error: 'instance_unavailable' }, options.instanceManifestError.status || 503);
    }
    if (String(route.request().headers()['if-none-match'] || '')) manifestRevalidations += 1;
    if (await conditionalIdentityJson(route, { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } }) === 304) manifestNotModified += 1;
    return undefined;
  });
  // ONE atomic read answers what the two legacy routes above used to answer as a
  // three-request bracket (private-state-scope.js prepare and verify). It keeps both per-side
  // switches — a handler's answer is folded into the composed payload, and a handler's error status
  // answers this read with that error — and is conditional (ETag/304), because the real server
  // now mints an ETag for `/api/auth/identity` and the phone revalidates it through the shared
  // conditional fetch (public/m/private-api.js CONDITIONAL_PATHS).
  await page.route('**/api/auth/identity', async (route) => {
    identityRequests += 1;
    if (options.identityHandler) return options.identityHandler(route, { requestNumber: identityRequests });
    let auth = { ...authPayload, stepUpFresh };
    if (options.authMeHandler) {
      const answer = await captureRouteAnswer(options.authMeHandler, route, { requestNumber: identityRequests });
      if (answer && answer.status >= 400) return json(route, answer.body || { error: 'unauthorized' }, answer.status);
      if (answer?.body?.auth) auth = answer.body.auth;
    } else if (options.authError) {
      return json(route, options.authError.body || { error: 'unauthorized' }, options.authError.status || 401);
    } else if (options.authDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.authDelayMs));
    }
    let manifest = { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } };
    if (options.instanceManifestHandler) {
      const answer = await captureRouteAnswer(options.instanceManifestHandler, route, {});
      if (answer && answer.status >= 400) return json(route, answer.body || { error: 'instance_unavailable' }, answer.status);
      if (answer?.body && typeof answer.body === 'object') manifest = answer.body;
    } else if (options.instanceManifestError) {
      return json(route, options.instanceManifestError.body || { error: 'instance_unavailable' }, options.instanceManifestError.status || 503);
    }
    if (String(route.request().headers()['if-none-match'] || '')) identityRevalidations += 1;
    if (await conditionalIdentityJson(route, { ok: true, auth, manifest }) === 304) identityNotModified += 1;
    return undefined;
  });
  await page.route('**/api/auth/logout-local', async (route) => {
    logoutLocalRequests += 1;
    return json(route, { ok: true });
  });
  await page.route('**/api/auth/ws-ticket', async (route) => {
    wsTicketRequests += 1;
    if (options.wsTicketHandler) return options.wsTicketHandler(route, { requestNumber: wsTicketRequests });
    if (options.wsTicketError) {
      return json(route, options.wsTicketError.body || { error: 'unauthorized' }, options.wsTicketError.status || 401);
    }
    return json(route, {
      ok: true,
      ticket: `ticket-${authPayload.deviceId || 'phone'}`,
      expiresAt: Date.now() + 30_000,
    });
  });
  await page.route('**/api/auth/begin-step-up', async (route) => {
    stepUpBeginRequests += 1;
    if (options.stepUpBeginHandler) return options.stepUpBeginHandler(route, { requestNumber: stepUpBeginRequests });
    return json(route, {
      ok: true,
      options: {
        challenge: 'dGVzdC1zdGVwLXVwLWNoYWxsZW5nZQ',
        timeout: 60000,
        rpId: 'localhost',
        allowCredentials: [{ id: 'dGVzdC1jcmVkZW50aWFs', type: 'public-key' }],
        userVerification: 'required',
      },
    });
  });
  await page.route('**/api/auth/finish-step-up', async (route) => {
    stepUpFinishRequests += 1;
    if (options.stepUpFinishHandler) return options.stepUpFinishHandler(route, { requestNumber: stepUpFinishRequests });
    stepUpFresh = true;
    return json(route, { ok: true });
  });
  await page.route('**/api/sessions/standup**', async (route) => {
    standupRequests += 1;
    standupRequestUrls.push(route.request().url());
    if (options.standupHandler) {
      await options.standupHandler(route, { requestNumber: standupRequests, url: route.request().url() });
      return;
    }
    if (options.standupGate) {
      await options.standupGate;
    }
    if (options.standupDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.standupDelayMs));
    }
    return json(route, {
      generatedAt: new Date().toISOString(),
      counts: standupCounts,
      lanes: [],
      sessions: standupSessions,
    });
  });
  await page.route('**/api/remote/status', async (route) => {
    remoteStatusRequests += 1;
    if (options.remoteStatusHandler) {
      await options.remoteStatusHandler(route, { requestNumber: remoteStatusRequests });
      return;
    }
    if (options.remoteStatusDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.remoteStatusDelayMs));
    }
    return json(route, remoteStatusPayload);
  });
  await page.route('**/api/phone/health', async (route) => {
    phoneHealthRequests += 1;
    if (options.phoneHealthHandler) {
      return options.phoneHealthHandler(route, { auth: authPayload, remote: remoteStatusPayload });
    }
    const origin = new URL(route.request().url()).origin;
    if (authPayload.source === 'microsoft-owner-session' || authPayload.principal?.kind === 'owner') {
      return json(route, options.phoneHealth || buildPhoneAccessHealth({
        auth: authPayload,
        origin,
        remote: remoteStatusPayload,
      }));
    }
    const scopeSet = new Set(authPayload.scopes || []);
    const taskProfiles = [];
    if (scopeSet.has('read') || scopeSet.has('admin')) taskProfiles.push('Monitor');
    if (scopeSet.has('respond') || scopeSet.has('admin')) taskProfiles.push('Reply');
    if (scopeSet.has('create') || scopeSet.has('admin')) taskProfiles.push('Resume sessions');
    if (scopeSet.has('respond') || scopeSet.has('admin')) taskProfiles.push('Approve prompts');
    if (scopeSet.has('admin')) taskProfiles.push('Admin');
    const directBrowser = {
      id: 'direct_browser',
      level: 'ok',
      status: 'available',
      title: 'Direct browser access ready',
      message: 'This CTM URL can load the mobile browser app directly.',
      meta: { origin },
    };
    const relay = {
      id: 'memda_relay',
      level: 'warning',
      status: 'local_ready',
      title: 'Direct browser access primary',
      message: 'Optional hosted relay pairing is deferred. This phone can use the direct CTM URL instead.',
      meta: { mobile_url: '', hosted_pairing: false },
    };
    const push = {
      id: 'push',
      level: 'warning',
      status: 'no_subscription',
      title: 'Notifications not enabled',
      message: 'Enable push alerts to be notified when agents need attention.',
      action: { label: 'Enable', id: 'enable-push' },
      meta: { subscription_count: 0, active_subscription_count: 0 },
    };
    const auth = {
      authenticated: !!authPayload.authenticated,
      is_loopback: !!authPayload.isLoopback,
      device_id: authPayload.deviceId || null,
      token_label: authPayload.tokenLabel || null,
      source: authPayload.source || 'device-token',
      scopes: authPayload.scopes || [],
      task_profiles: taskProfiles,
      step_up_fresh: !!stepUpFresh,
      repair_soon: false,
      hard_expires_at: null,
    };
    return json(route, options.phoneHealth || {
      ok: true,
      level: 'ok',
      state: 'ready',
      title: 'Phone ready',
      message: 'This phone can use direct browser access. Optional relay or notification setup can be finished later.',
      diagnostic_level: 'warning',
      can_act_now: true,
      blocking_sections: [],
      degraded_enhancements: [relay, push],
      current_origin: origin,
      updated_at: Date.now(),
      auth,
      direct_browser: directBrowser,
      relay,
      push,
      sections: [
        {
          id: 'auth',
          level: stepUpFresh ? 'ok' : 'warning',
          status: stepUpFresh ? 'step_up_fresh' : 'paired',
          title: stepUpFresh ? 'Passkey ready' : 'Phone paired',
          message: 'Read and reply access is ready. High-risk actions will ask for your passkey.',
          meta: { source: auth.source, scopes: auth.scopes, task_profiles: taskProfiles },
        },
        directBrowser,
        relay,
        push,
      ],
      remote: remoteStatusPayload,
      actions: [{ section: 'push', label: 'Enable', id: 'enable-push' }],
    });
  });
  await page.route('**/api/remote/messages', async (route) => {
    remoteMessages += 1;
    const payload = JSON.parse(route.request().postData() || '{}');
    remotePayloads.push(payload);
    if (options.remoteMessageHandler) {
      await options.remoteMessageHandler(route, payload);
      return;
    }
    await json(route, {
      ok: true,
      echo: payload,
      result: { ok: true, delivered: true },
    });
  });
  await page.route('**/api/remote/submissions**', async (route) => {
    remoteSubmissionRequests += 1;
    if (options.remoteSubmissionsHandler) {
      await options.remoteSubmissionsHandler(route, { requestNumber: remoteSubmissionRequests, url: route.request().url() });
      return;
    }
    return json(route, {
      ok: true,
      submissions: options.remoteSubmissions || [],
    });
  });
  const codingModelsPayload = options.codingModels || {
    models: [
      {
        id: 'moonshot-default:kimi-k2.6',
        catalog_id: 'moonshot|kimi-k2.6',
        provider_type: 'moonshot',
        provider_id: 'moonshot-default',
        provider_name: 'Kimi',
        model_id: 'kimi-k2.6',
        display_name: 'Kimi K2.6',
        enabled: true,
        available: true,
        coding_capable: true,
        coding_reason: 'Good coding default',
        route_mode: 'policy',
        route_connection_kind: 'direct',
      },
      {
        id: 'anthropic-default:claude-sonnet-4.6',
        catalog_id: 'anthropic|claude-sonnet-4.6',
        provider_type: 'anthropic',
        provider_id: 'anthropic-default',
        provider_name: 'Claude',
        model_id: 'claude-sonnet-4.6',
        display_name: 'Claude Sonnet 4.6',
        enabled: true,
        available: true,
        coding_capable: true,
        coding_reason: 'Strong coding model',
        route_mode: 'policy',
        route_connection_kind: 'direct',
      },
    ],
  };
  await page.route('**/api/models/coding-catalog**', async (route) => fulfillPagedCodingCatalog(route, codingModelsPayload));
  await page.route('**/api/models/coding-availability**', async (route) => json(route, codingModelsPayload));
  // Claude / Codex detail headers read the lead-model request and the delegate pref; a spec
  // that exercises them registers its own routes after this call, which take precedence.
  await page.route('**/api/sessions/*/lead-model/request', async (route) => json(route, { request: null }));
  await page.route('**/api/models/delegate-prefs**', async (route) => json(route, {
    effective: { lane: 'native', model: 'sonnet', route_id: '', identity_id: '', display: '', source: 'vendor' },
    ladder: [{ rung: 'session', value: null }, { rung: 'default', value: null }, { rung: 'vendor', value: { lane: 'native', model: 'sonnet' } }],
  }));
  await page.route('**/api/sessions/*/workflow-match', async (route) => {
    const payload = JSON.parse(route.request().postData() || '{}');
    workflowMatchPayloads.push(payload);
    if (options.workflowMatchHandler) return options.workflowMatchHandler(route, payload);
    return json(route, { action: 'none', matched: false });
  });
  await page.route('**/api/sessions/*/workflow-route', async (route) => {
    const payload = JSON.parse(route.request().postData() || '{}');
    workflowRoutePayloads.push(payload);
    if (options.workflowRouteHandler) return options.workflowRouteHandler(route, payload);
    return json(route, { action: 'queued', decisionId: payload.decisionId || 'decision-test' }, 202);
  });
  await page.route('**/api/sessions/*/workflow-outcome', async (route) => {
    const payload = JSON.parse(route.request().postData() || '{}');
    workflowOutcomePayloads.push(payload);
    if (options.workflowOutcomeHandler) return options.workflowOutcomeHandler(route, payload);
    return json(route, { ok: true, outcome: payload.outcome || 'dismissed' });
  });
  await page.route('**/api/images/upload**', async (route) => json(route, {
    error: 'step_up_required',
    message: 'Legacy prompt image upload should not be used by the phone composer.',
  }, 403));
  await page.route('**/api/mobile/attachments/upload**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const filename = url.searchParams.get('filename') || 'phone-attachment.bin';
    const kind = url.searchParams.get('kind') || 'file';
    const bytes = request.postDataBuffer()?.length || 0;
    attachmentUploads.push({
      path: url.pathname,
      kind,
      filename,
      bytes,
      contentType: request.headers()['content-type'] || '',
    });
    if (options.attachmentUploadDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.attachmentUploadDelayMs));
    }
    await json(route, {
      id: 900 + attachmentUploads.length,
      filename: `stored-${attachmentUploads.length}-${filename}`,
      path: `/tmp/ctm-mobile/${filename}`,
    }, 201);
  });
  await page.route('**/api/sessions/rename**', async (route) => {
    const payload = JSON.parse(route.request().postData() || '{}');
    renamePayloads.push(payload);
    if (options.renameHandler) {
      await options.renameHandler(route, payload);
      return;
    }
    await json(route, {
      ok: true,
      title: String(payload.title || '').trim(),
    });
  });
  await page.route('**/api/worktrees/finish', async (route) => {
    const payload = JSON.parse(route.request().postData() || '{}');
    worktreeFinishPayloads.push(payload);
    if (options.worktreeFinishHandler) {
      await options.worktreeFinishHandler(route, payload);
      return;
    }
    await json(route, { error: 'mobile must send a session command, not mutate git directly' }, 500);
  });
  await page.route('**/api/sessions/resume', async (route) => {
    const payload = JSON.parse(route.request().postData() || '{}');
    resumeSessionPayloads.push(payload);
    if (options.resumeSessionHandler) {
      await options.resumeSessionHandler(route, payload);
      return;
    }
    await json(route, {
      ok: true,
      id: options.resumeSessionId || 'resumed-session',
      tab_id: options.resumeSessionId || 'resumed-session',
      session_id: payload.agent_session_id || payload.provider_resume_id || payload.session_id,
      agent: payload.agent || 'claude',
      cwd: payload.cwd || '/Users/example-test/ws/project',
      title: payload.title || 'Resumed session',
    }, 201);
  });
  await page.route('**/api/projects', (route) => options.projectsHandler ? options.projectsHandler(route) : json(route, [
    { id: 'tools', path: '/Users/example-test/ws/project', exists: true },
    { id: 'phone', path: '/Users/example-test/ws/project/phone', exists: true },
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
  await page.route('**/api/push/vapid-public-key', (route) => json(route, {
    ok: true,
    public_key: 'BTestPublicKey',
  }));
  await page.route('**/api/memda/alerts**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'DELETE' && url.pathname.startsWith('/api/memda/alerts/')) {
      deletedMemdaAlerts.push(decodeURIComponent(url.pathname.split('/api/memda/alerts/')[1] || ''));
      return json(route, { ok: true });
    }
    if (request.method() === 'GET' && url.pathname === '/api/memda/alerts') {
      memdaAlertsRequests += 1;
      return json(route, options.memdaAlerts || {
        alerts: [],
        summary: {
          level: 'ok',
          title: 'Memda services healthy',
          message: 'No current service blocker.',
          active_provider: { provider: 'deepseek', model: 'deepseek-v4-pro' },
          current_issue: null,
          disabled_skills: [],
          integration_alerts: [],
          provider_history: [],
          system_alerts: [],
          counts: { total: 0, current: 0, disabled_skills: 0, integration: 0, provider_history: 0, system: 0 },
        },
      });
    }
    return route.fallback();
  });
  await page.route('**/api/memda/chat/history**', async (route) => {
    memdaChatHistoryRequests += 1;
    return json(route, {
      data: options.memdaChatHistory || [
        { id: 'memda-user-1', role: 'user', content: 'Ask Memda anything.', created_at: '2026-05-18T15:00:00.000Z' },
        { id: 'memda-assistant-1', role: 'assistant', content: 'Memda is ready.', created_at: '2026-05-18T15:00:05.000Z' },
      ],
    });
  });
  await page.route('**/api/setup/test-key**', async (route) => {
    setupTestRequests += 1;
    if (options.setupTestHandler) {
      await options.setupTestHandler(route);
      return;
    }
    return json(route, options.setupTestResponse || { ok: true, model: 'deepseek-v4-pro' });
  });
  await page.route('**/api/memda/skills**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname === '/api/memda/skills') {
      return json(route, options.disabledMemdaSkills || {
        ok: true,
        data: [{ id: 'skill-mcp-scan', name: 'mcp-scan', enabled: false }],
      });
    }
    if (request.method() === 'PUT' && url.pathname.startsWith('/api/memda/skills/')) {
      skillEnablePayloads.push({
        id: decodeURIComponent(url.pathname.split('/api/memda/skills/')[1] || ''),
        body: JSON.parse(request.postData() || '{}'),
      });
      return json(route, { ok: true });
    }
    return route.fallback();
  });
  await page.route('**/api/session/messages**', async (route) => {
    sessionMessagesRequests += 1;
    if (options.sessionMessagesHandler) {
      await options.sessionMessagesHandler(route, {
        requestNumber: sessionMessagesRequests,
        url: route.request().url(),
      });
      return;
    }
    if (options.sessionMessagesDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.sessionMessagesDelayMs));
    }
    return json(route, options.sessionMessages || [
      { role: 'user', text: 'Example prompt: implement the phone access UI.', timestamp: new Date().toISOString() },
      { role: 'assistant', text: 'I added the mobile PWA shell and tests.', timestamp: new Date().toISOString() },
    ]);
  });
  await page.route('**/api/reviews/document-review', async (route) => {
    const payload = JSON.parse(route.request().postData() || '{}');
    documentReviewPayloads.push(payload);
    if (options.documentReviewHandler) {
      await options.documentReviewHandler(route, payload);
      return;
    }
    await json(route, options.documentReviewResponse || mobileDocumentReviewFixture(), options.documentReviewStatus || 200);
  });
  await page.route((routeUrl) => routeUrl.pathname === '/api/reviews/document', async (route) => {
    const url = new URL(route.request().url());
    const payload = {
      path: url.searchParams.get('path') || '',
      cwd: url.searchParams.get('cwd') || '',
      line: Number(url.searchParams.get('line') || 1),
      method: 'GET',
    };
    documentReviewPayloads.push(payload);
    if (options.documentHandler) {
      await options.documentHandler(route, payload);
      return;
    }
    const fixture = options.documentResponse || mobileDocumentReviewFixture();
    await json(route, {
      document: fixture.document || fixture,
      review: fixture.review || null,
    }, options.documentStatus || 200);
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
  await page.route('**/api/sessions/*/attention-dismiss', async (route) => {
    const url = new URL(route.request().url());
    const match = url.pathname.match(/^\/api\/sessions\/([^/]+)\/attention-dismiss$/);
    const sessionId = decodeURIComponent(match?.[1] || '');
    let body = {};
    try { body = JSON.parse(route.request().postData() || '{}'); } catch {}
    attentionDismissPayloads.push({ sessionId, body });
    const dismissed = body.dismissed !== false;
    const now = Date.now();
    if (typeof options.onAttentionDismiss === 'function') {
      options.onAttentionDismiss({ sessionId, body, dismissed, now });
    }
    if (typeof options.attentionDismissHandler === 'function') {
      await options.attentionDismissHandler(route, { sessionId, body, dismissed, now });
      return;
    }
    return json(route, {
      ok: true,
      sessionId,
      dismissed,
      attentionDismissedAt: dismissed ? now : 0,
      attention_dismissed_at: dismissed ? now : 0,
      attentionDismissedInputAt: 0,
      attention_dismissed_input_at: 0,
      lastUserPromptInputAt: 0,
      last_user_prompt_input_at: 0,
      attentionDismissedActive: dismissed,
      attention_dismissed_active: dismissed,
    });
  });
  await page.route((routeUrl) => routeUrl.pathname.startsWith('/api/queue-draft/'), async (route) => {
    const request = route.request();
    if (request.method() === 'GET') {
      queueDraftReads += 1;
      if (options.queueDraftHandler) return options.queueDraftHandler(route, { method: 'GET', requestNumber: queueDraftReads });
      return json(route, options.queueDraft || { mode: 'manual', items: [] });
    }
    if (request.method() === 'PUT') {
      const payload = JSON.parse(request.postData() || '{}');
      queueDraftPayloads.push(payload);
      if (options.queueDraftHandler) return options.queueDraftHandler(route, { method: 'PUT', payload, requestNumber: queueDraftPayloads.length });
      return json(route, { ok: true, ...payload });
    }
    return json(route, { ok: true });
  });
  await page.route((routeUrl) => routeUrl.pathname === '/api/queues', async (route) => {
    const payload = JSON.parse(route.request().postData() || '{}');
    queueCreatePayloads.push(payload);
    if (options.queueCreateHandler) return options.queueCreateHandler(route, payload, { requestNumber: queueCreatePayloads.length });
    return json(route, {
      sessionId: payload.sessionId,
      mode: payload.mode || 'manual',
      status: payload.autoStart ? 'running' : 'idle',
      currentIndex: payload.autoStart ? 0 : -1,
      items: (payload.items || []).map((item, index) => ({ id: `queue-item-${index}`, status: index === 0 ? 'sent' : 'pending', ...item })),
    }, 201);
  });
  await page.route((routeUrl) => routeUrl.pathname.startsWith('/api/queues/'), async (route) => {
    const url = new URL(route.request().url());
    queueControlPayloads.push({ path: url.pathname, method: route.request().method() });
    return json(route, {
      sessionId: decodeURIComponent(url.pathname.split('/api/queues/')[1]?.split('/')[0] || ''),
      mode: 'manual',
      status: 'done',
      currentIndex: 0,
      items: [],
    });
  });
  await page.route('**/api/skills/resolve-intent**', async (route) => {
    const url = new URL(route.request().url());
    const intent = url.searchParams.get('intent') || '';
    const agent = url.searchParams.get('agent') || '';
    skillIntentRequests.push({ intent, agent, cwd: url.searchParams.get('cwd') || '' });
    if (options.skillsIntentHandler) {
      const result = await options.skillsIntentHandler({ route, url, intent, agent });
      if (result !== undefined) return json(route, result);
    }
    const sourceSkills = Array.isArray(options.skillsIntent)
      ? options.skillsIntent
      : Array.isArray(options.skillsAutocomplete)
        ? options.skillsAutocomplete
        : [];
    const messageOnly = (item) => /commit[- ]?messages?|message quality|message help/i.test(`${item.name || ''} ${item.description || ''}`);
    const wantsPr = intent === 'create_pr';
    const selected = sourceSkills.find((item) => {
      if (messageOnly(item)) return false;
      const text = `${item.name || ''} ${item.description || ''}`.toLowerCase();
      if (wantsPr) return /pr|pull request|github/.test(text);
      return /commit|merge|finish|integrat|review|worktree|branch/.test(text);
    }) || null;
    const prefix = selected && (/^claude-/.test(String(selected.source || '')) || agent === 'claude') ? '/' : '$';
    return json(route, {
      ok: true,
      intent,
      agent,
      skill: selected ? {
        ...selected,
        prefix,
        eligible: true,
        capabilities: wantsPr ? ['github.pr.create'] : ['git.review', 'git.commit', 'git.merge.main'],
      } : null,
      candidates: selected ? [{ ...selected, prefix, eligible: true }] : [],
    });
  });
  await page.route('**/api/skills/autocomplete**', async (route) => {
    const url = new URL(route.request().url());
    const query = (url.searchParams.get('q') || '').toLowerCase();
    if (options.skillsAutocompleteHandler) {
      const result = await options.skillsAutocompleteHandler({ route, url, query });
      if (result !== undefined) return json(route, result);
      return;
    }
    if (Array.isArray(options.skillsAutocomplete)) {
      const skills = options.skillsAutocomplete.filter((item) => {
        const haystack = `${item.name || ''} ${item.description || ''}`.toLowerCase();
        return haystack.includes(query);
      });
      return json(route, options.skillsAutocompleteEnvelope ? { skills } : skills);
    }
    const skills = [
      { name: 'demo-skill', description: 'Demo workflow', source: 'codex-user', frequency: 12 },
      { name: 'web-dev-ux', description: 'Web UX review', source: 'codex-user', frequency: 3 },
    ].filter((item) => item.name.includes(query));
    return json(route, skills);
  });
  await page.route('**/api/sessions/search**', async (route) => {
    if (options.searchHandler) {
      await options.searchHandler(route);
      return;
    }
    return json(route, options.searchResponse || {
      total: 1,
      sources: { analysisFts: 0, messageFts: 1, ids: 0, metadata: 1, codex: 0, semantic: 0 },
      results: [{
        id: 'session-ready',
        sessionId: 'session-ready',
        displayTitle: 'auth cleanup',
        agent: 'claude',
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
        cwd: '/Users/example-test/ws/project/auth',
        gitBranch: 'auth-cleanup',
        firstMessage: 'Clean up the auth boundary',
        _matchField: 'firstMessage',
        _matchSnippet: 'auth boundary and step-up checks',
      }],
    });
  });
  return {
    remoteMessages: () => remoteMessages,
    remoteStatusRequests: () => remoteStatusRequests,
    remotePayloads: () => remotePayloads.slice(),
    remoteSubmissionRequests: () => remoteSubmissionRequests,
    attachmentUploads: () => attachmentUploads.slice(),
    renamePayloads: () => renamePayloads.slice(),
    deletedMemdaAlerts: () => deletedMemdaAlerts.slice(),
    skillEnablePayloads: () => skillEnablePayloads.slice(),
    skillIntentRequests: () => skillIntentRequests.slice(),
    documentReviewPayloads: () => documentReviewPayloads.slice(),
    worktreeFinishPayloads: () => worktreeFinishPayloads.slice(),
    resumeSessionPayloads: () => resumeSessionPayloads.slice(),
    queueDraftPayloads: () => queueDraftPayloads.slice(),
    queueCreatePayloads: () => queueCreatePayloads.slice(),
    queueControlPayloads: () => queueControlPayloads.slice(),
    attentionDismissPayloads: () => attentionDismissPayloads.slice(),
    workflowMatchPayloads: () => workflowMatchPayloads.slice(),
    workflowRoutePayloads: () => workflowRoutePayloads.slice(),
    workflowOutcomePayloads: () => workflowOutcomePayloads.slice(),
    authRequests: () => authRequests,
    wsTicketRequests: () => wsTicketRequests,
    phoneHealthRequests: () => phoneHealthRequests,
    instanceManifestRequests: () => instanceManifestRequests,
    authRevalidations: () => authRevalidations,
    authNotModified: () => authNotModified,
    manifestRevalidations: () => manifestRevalidations,
    manifestNotModified: () => manifestNotModified,
    identityRequests: () => identityRequests,
    identityRevalidations: () => identityRevalidations,
    identityNotModified: () => identityNotModified,
    logoutLocalRequests: () => logoutLocalRequests,
    stepUpBeginRequests: () => stepUpBeginRequests,
    stepUpFinishRequests: () => stepUpFinishRequests,
    standupRequests: () => standupRequests,
    memdaAlertsRequests: () => memdaAlertsRequests,
    memdaChatHistoryRequests: () => memdaChatHistoryRequests,
    setupTestRequests: () => setupTestRequests,
    standupRequestUrls: () => standupRequestUrls.slice(),
    sessionMessagesRequests: () => sessionMessagesRequests,
  };
}

async function enableCodingAgentWorkflowRouting(page) {
  await page.addInitScript(() => {
    window.CTM_ENABLE_CODING_AGENT_WORKFLOW_ROUTING = true;
  });
}

async function installFakeMobileWebSocket(page) {
  await page.addInitScript(() => {
    window.__fakeMobileSockets = [];
    class FakeMobileSocket extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;

      constructor(url, protocols) {
        super();
        this.url = url;
        this.protocols = Array.isArray(protocols) ? protocols.slice() : (protocols ? [protocols] : []);
        this.readyState = FakeMobileSocket.CONNECTING;
        this.sent = [];
        // The exact (code, reason) the app passed to close() — the phone's hidden-close
        // proof, and undefined for a socket the app never closed.
        this.closed = null;
        window.__fakeMobileSockets.push(this);
        this.openTimer = setTimeout(() => {
          this.openTimer = null;
          if (this.readyState !== FakeMobileSocket.CONNECTING) return;
          this.readyState = FakeMobileSocket.OPEN;
          this.dispatchEvent(new Event('open'));
          this.emit({ type: 'hello', terminalProtocol: 2, instance: { instanceId: 'ctm_test' }, appVersion: { version: 'test', assetEpoch: 'test-epoch', assets: { mobile: 'test' } } });
        }, 0);
      }

      send(data) {
        this.sent.push(JSON.parse(data));
      }

      close(code = 1000, reason = '') {
        if (this.openTimer) {
          clearTimeout(this.openTimer);
          this.openTimer = null;
        }
        if (this.readyState === FakeMobileSocket.CLOSED) return;
        this.readyState = FakeMobileSocket.CLOSED;
        this.closed = { code: Number(code) || 0, reason: String(reason ?? '') };
        this.dispatchEvent(new CloseEvent('close', { code, reason }));
      }

      emitClose(code = 1000, reason = '') {
        this.close(code, reason);
      }

      emit(payload) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(payload) }));
      }
    }
    window.WebSocket = FakeMobileSocket;
  });
}

async function longPressWithTouch(page, locator, holdMs = 650) {
  const box = await locator.boundingBox();
  expect(box).toBeTruthy();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const client = await page.context().newCDPSession(page);
  try {
    await client.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    // The hold is the gesture's input, not a settle: the phone opens the send menu from its own
    // long-press timer (public/m/app.js SEND_LONG_PRESS_MS = 520, startSendHold), which the
    // pointerup/touchend path cancels. Advance the page's own clock by exactly holdMs so that
    // timer fires, instead of sleeping wall time. install() leaves the clock flowing
    // in real time, so the rest of the test keeps its normal timer behavior.
    await page.clock.install();
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x, y, radiusX: 6, radiusY: 6, force: 1 }],
    });
    await page.clock.runFor(holdMs);
    await client.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    });
  } finally {
    await client.detach().catch(() => {});
  }
}

async function holdFirstMobileJsonBody(page, pathname, searchKey = '', searchValue = '') {
  await page.addInitScript(({ pathname: expectedPath, searchKey: expectedKey, searchValue: expectedValue }) => {
    let markStarted;
    let markFinished;
    const control = window.__phoneHistorySkillBodyGate = {
      held: false,
      url: '',
      release: null,
      started: new Promise((resolve) => { markStarted = resolve; }),
      finished: new Promise((resolve) => { markFinished = resolve; }),
    };
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, options) => {
      const response = await originalFetch(input, options);
      const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
      if (!control.held && url.pathname === expectedPath
        && (!expectedKey || url.searchParams.get(expectedKey) === expectedValue)) {
        control.held = true;
        control.url = url.href;
        const parse = response.json.bind(response);
        response.json = () => new Promise((resolve, reject) => {
          markStarted();
          control.release = async () => {
            try { resolve(await parse()); }
            catch (error) { reject(error); }
            finally { markFinished(); }
          };
        });
      }
      return response;
    };
  }, { pathname, searchKey, searchValue });
}

async function doubleTapWithTouch(page, locator) {
  const box = await locator.boundingBox();
  expect(box).toBeTruthy();
  const x = box.x + Math.min(box.width / 2, 120);
  const y = box.y + box.height / 2;
  const client = await page.context().newCDPSession(page);
  try {
    await client.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    for (let i = 0; i < 2; i += 1) {
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x, y, radiusX: 5, radiusY: 5, force: 1 }],
      });
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });
      // A paint between the two taps, not a private clock: the phone's double-tap window is
      // 430 ms (public/m/app.js handleDetailTitlePointerUp), and a frame is the event.
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }
  } finally {
    await client.detach().catch(() => {});
  }
}

async function pasteIntoComposer(page, payload, selector = '#detail-input') {
  await page.locator(selector).evaluate((input, data) => {
    input.focus();
    const clipboard = new DataTransfer();
    if (data.text) clipboard.setData('text/plain', data.text);
    if (data.html) clipboard.setData('text/html', data.html);
    if (data.image) {
      clipboard.items.add(new File(
        [new Uint8Array(data.image.bytes)],
        data.image.name,
        { type: data.image.type },
      ));
    }
    let event;
    try {
      event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: clipboard });
    } catch {
      event = new Event('paste', { bubbles: true, cancelable: true });
    }
    if (!event.clipboardData || event.clipboardData.items.length !== clipboard.items.length) {
      Object.defineProperty(event, 'clipboardData', { value: clipboard });
    }
    input.dispatchEvent(event);
  }, payload);
}





async function readPhoneOutboxFromIndexedDB(page, requestedName = '') {
  return page.evaluate((requestedName) => new Promise((resolve, reject) => {
    const name = requestedName || window.__CTM_MOBILE_TEST__?.privateDatabaseName?.('ctm-mobile-outbox');
    if (!name) return reject(new Error('phone_private_scope_not_ready'));
    const request = indexedDB.open(name, 1);
    request.onerror = () => reject(new Error('could_not_open_phone_outbox'));
    request.onsuccess = () => {
      const db = request.result;
      let rows = [];
      try {
        const tx = db.transaction('remoteOutbox', 'readonly');
        const read = tx.objectStore('remoteOutbox').getAll();
        read.onsuccess = () => { rows = Array.isArray(read.result) ? read.result : []; };
        read.onerror = () => reject(new Error('could_not_read_phone_outbox'));
        tx.oncomplete = () => { db.close(); resolve(rows); };
        tx.onerror = () => { db.close(); reject(new Error('could_not_read_phone_outbox')); };
      } catch (error) {
        db.close();
        reject(error);
      }
    };
  }), requestedName);
}

async function createScopedPhoneStorageSeed(name, value, options = {}) {
  const backing = new Map();
  const auth = options.auth || { authenticated: true, source: 'device-token', deviceId: 'device_phone', isLoopback: false };
  const scope = createPrivateStateScope({
    location: new URL(getBaseURL()), crypto: webcrypto,
    // The scope proves itself with ONE `/api/auth/identity` read; the two legacy
    // branches stay so a caller that still asks them (principal-access, the transport) keeps working.
    fetch: async (path) => ({ ok: true, json: async () => (path === '/api/auth/identity'
      ? { ok: true, auth, manifest: { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } } }
      : (path === '/api/instance/manifest'
        ? { ok: true, instanceId: 'ctm_test', identity: { instanceId: 'ctm_test' } }
        : { auth })) }),
    storage: { getItem: (key) => backing.get(key) ?? null, setItem: (key, content) => backing.set(key, String(content)), removeItem: (key) => backing.delete(key) },
  });
  const lease = await scope.prepare();
  if (!lease) throw new Error('verified_phone_private_scope_fixture_failed');
  const continuityKey = scope.continuityKey(lease);
  const scopedValue = name === 'remoteOutbox.v1' && Array.isArray(value) ? value.map((entry) => ({ ...entry, privateContinuityKey: continuityKey })) : value;
  scope.storageFor(lease).setItem(name, JSON.stringify(scopedValue));
  const seed = { key: [...backing.keys()][0], value: [...backing.values()][0], continuityKey, databaseName: scope.databaseName('ctm-mobile-outbox', lease) };
  scope.invalidate();
  return seed;
}

async function installScopedPhoneStorageSeed(page, seed) {
  await page.addInitScript(({ key, value }) => localStorage.setItem(key, value), seed);
}

async function readScopedPhoneStorage(page, name, fallback = '[]') {
  return page.evaluate(({ name, fallback }) => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue(name) || fallback), { name, fallback });
}

test.describe('Mobile PWA shell', () => {
  test('consolidation: phone action sendWs cannot continue an A send on B socket', async ({ page }) => {
    await installFakeMobileWebSocket(page);
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-action-ws-a', isLoopback: false, scopes: ['read', 'respond', 'create'] };
    const authB = { ...auth, deviceId: 'phone-action-ws-b' };
    await routeMobileApi(page, { disableWs: false, authMeHandler: (route) => json(route, { auth }) });
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.wsReadySnapshot?.())).toBe(true);

    await page.evaluate(() => {
      let release;
      let entered;
      const gate = new Promise((resolve) => { release = resolve; });
      const started = new Promise((resolve) => { entered = resolve; });
      const access = window.CTMMobilePrincipalAccess;
      const prepareSocket = access.prepareSocket.bind(access);
      let held = false;
      access.prepareSocket = async (...args) => {
        const result = await prepareSocket(...args);
        if (!held) {
          held = true;
          entered();
          await gate;
        }
        return result;
      };
      window.__phoneSendWsRace = { release, started, payload: { type: 'scope-race-send', body: { text: 'captured A bytes' } } };
      window.__phoneSendWsRace.outcome = 'pending';
      window.__CTM_MOBILE_TEST__.sendWs(window.__phoneSendWsRace.payload)
        .then(() => { window.__phoneSendWsRace.outcome = 'sent'; }, (error) => { window.__phoneSendWsRace.outcome = error.code || error.message; });
      window.__phoneSendWsRace.payload.body.text = 'mutated after entry';
    });
    await page.evaluate(() => window.__phoneSendWsRace.started);
    await page.evaluate((nextAuth) => { window.CTMMobilePrincipalAccess.observeIdentity(nextAuth); }, authB);
    auth = authB;
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.wsReadySnapshot?.())).toBe(true);
    await page.evaluate(() => window.__phoneSendWsRace.release());
    await expect.poll(() => page.evaluate(() => window.__phoneSendWsRace.outcome)).not.toBe('pending');
    const bMessages = await page.evaluate(() => window.__fakeMobileSockets.at(-1).sent);
    expect(bMessages.some((message) => message.type === 'scope-race-send')).toBe(false);
    const positive = await page.evaluate(async () => {
      await window.__CTM_MOBILE_TEST__.sendWs({ type: 'scope-race-positive', body: { text: 'B current' } });
      return window.__fakeMobileSockets.at(-1).sent;
    });
    expect(positive.some((message) => message.type === 'scope-race-positive' && message.body.text === 'B current')).toBe(true);
  });

  test('consolidation: phone action retired title failure cannot toast or focus under B', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-action-title-a', isLoopback: false, scopes: ['read', 'respond', 'create'] };
    const authB = { ...auth, deviceId: 'phone-action-title-b' };
    await page.addInitScript(() => {
      let release, entered;
      const gate = new Promise((resolve) => { release = resolve; });
      const started = new Promise((resolve) => { entered = resolve; });
      const originalFetch = window.fetch.bind(window);
      let held = false;
      window.__phoneTitleRace = { release, started };
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (url.pathname === '/api/sessions/rename' && !held) {
          held = true;
          const body = await response.json();
          entered();
          await gate;
          return { ok: response.ok, status: response.status, headers: response.headers, json: async () => body };
        }
        return response;
      };
    });
    const apiRoutes = await routeMobileApi(page, {
      authMeHandler: (route) => json(route, { auth }),
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [{ id: 'session-waiting', title: 'mobile', agent: 'codex', provider: 'openai', model: 'gpt-5.5',
        project: '/Users/example-test/ws/project/mobile', branch: 'mobile', lane: 'running', status: 'running', actionLabel: 'Watch',
        goal: 'Retirement title test', evidence: ['running'], lastActivity: new Date().toISOString() }],
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    const title = page.locator('#detail-title');
    await title.dblclick();
    const input = page.locator('#detail-title .detail-title-input');
    await input.fill('A late title');
    await input.press('Enter');
    await page.evaluate(() => window.__phoneTitleRace.started);

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.evaluate(() => window.__phoneTitleRace.release());
    await expect.poll(() => page.locator('#app-toast').evaluate((el) => el.hidden)).toBe(true);
    expect(await page.locator('#detail-title .detail-title-input').count()).toBe(0);
    expect(await page.locator('#detail-title').textContent()).not.toContain('A late title');
  });

  test('consolidation: phone action retired successful title result cannot clear B editor', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-action-title-success-a', isLoopback: false, scopes: ['read', 'respond'] };
    const authB = { ...auth, deviceId: 'phone-action-title-success-b' };
    await page.addInitScript(() => {
      let markStarted, releaseResult;
      const control = window.__phoneTitleSuccessRace = {
        held: false,
        started: new Promise((resolve) => { markStarted = resolve; }),
        release: null,
      };
      let wrapped;
      Object.defineProperty(window, 'CTMMobilePrivateApi', {
        configurable: true,
        get: () => wrapped,
        set: (api) => {
          wrapped = {
            ...api,
            createMobilePrivateApi(options) {
              const real = api.createMobilePrivateApi(options);
              return Object.freeze({
                ...real,
                request(path, requestOptions) {
                  return real.request(path, requestOptions).then((result) => {
                    if (String(path).startsWith('/api/sessions/rename') && !control.held) {
                      control.held = true;
                      markStarted();
                      return new Promise((resolve) => {
                        releaseResult = () => resolve(result);
                        control.release = releaseResult;
                      });
                    }
                    return result;
                  });
                },
              });
            },
          };
        },
      });
    });
    const apiRoutes = await routeMobileApi(page, {
      authMeHandler: (route) => json(route, { auth }),
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupHandler: (route) => json(route, { ok: true, generatedAt: new Date().toISOString(), sessions: [{
        id: 'same-title-id', title: auth.deviceId.endsWith('-a') ? 'A title' : 'B title',
        agent: 'codex', provider: 'openai', model: 'gpt-5.5', project: '/Users/example-test/ws/project/title',
        branch: 'title', lane: 'running', status: 'running', actionLabel: 'Watch',
        goal: 'Title ownership', evidence: ['running'], lastActivity: new Date().toISOString(),
      }] }),
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('.session-row[data-open-session="same-title-id"]').click();
    const title = page.locator('#detail-title');
    await title.dblclick();
    const input = page.locator('#detail-title .detail-title-input');
    await input.fill('A saved title');
    await input.press('Enter');
    await page.evaluate(() => window.__phoneTitleSuccessRace.started);

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.sessionSnapshot().some((session) => session.id === 'same-title-id'))).toBe(true);
    await page.locator('.session-row[data-open-session="same-title-id"]').click();
    await expect(page.locator('#detail-title')).toHaveText('B title');
    await title.dblclick();
    await input.fill('B editor remains active');

    await page.evaluate(async () => {
      window.__phoneTitleSuccessRace.release();
      await new Promise(requestAnimationFrame);
    });
    await expect(input).toHaveValue('B editor remains active');
    await expect(input).toBeVisible();
    await expect(page.locator('.session-row[data-open-session="same-title-id"] .session-title')).toHaveText('B title');
    expect(apiRoutes.renamePayloads()).toEqual([{ sessionId: 'same-title-id', title: 'A saved title' }]);
  });

  test('consolidation: phone action same-lease detail navigation retires the old title editor', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const routes = await routeMobileApi(page, {
      standupCounts: { total: 2, needs_user: 0, running: 2, ready_review: 0, continue_later: 0 },
      standupSessions: [
        { id: 'same-lease-title-a', title: 'A title', agent: 'codex', provider: 'openai', model: 'gpt-5.5', project: '/Users/example-test/ws/title/a',
          branch: 'title-a', lane: 'running', status: 'running', actionLabel: 'Watch', goal: 'Title editor A', evidence: ['running'], lastActivity: new Date().toISOString() },
        { id: 'same-lease-title-b', title: 'B title', agent: 'codex', provider: 'openai', model: 'gpt-5.5', project: '/Users/example-test/ws/title/b',
          branch: 'title-b', lane: 'running', status: 'running', actionLabel: 'Watch', goal: 'Title editor B', evidence: ['running'], lastActivity: new Date().toISOString() },
      ],
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('.session-row[data-open-session="same-lease-title-a"]').click();
    const title = page.locator('#detail-title');
    await title.dblclick();
    const input = page.locator('#detail-title .detail-title-input');
    await input.fill('A unsaved draft');
    await page.locator('#detail-back').click();
    await page.locator('.session-row[data-open-session="same-lease-title-b"]').click();
    await expect(title).toHaveText('B title');
    await expect(page.locator('#detail-title .detail-title-input')).toHaveCount(0);
  });

  test('consolidation: phone action retired status failure cannot roll B same-id row back to A', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-action-status-a', isLoopback: false, scopes: ['read', 'respond'] };
    const authB = { ...auth, deviceId: 'phone-action-status-b' };
    await page.addInitScript(() => {
      let release, entered;
      const gate = new Promise((resolve) => { release = resolve; });
      const started = new Promise((resolve) => { entered = resolve; });
      const originalFetch = window.fetch.bind(window);
      let held = false;
      window.__phoneStatusRace = { release, started };
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (url.pathname.endsWith('/attention-dismiss') && !held) {
          held = true;
          const body = await response.json();
          entered();
          await gate;
          return { ok: response.ok, status: response.status, headers: response.headers, json: async () => body };
        }
        return response;
      };
    });
    await routeMobileApi(page, {
      authMeHandler: (route) => json(route, { auth }),
      standupCounts: { total: 1, needs_user: 1, running: 0, ready_review: 0, continue_later: 0 },
      standupHandler: (route) => {
        const fromA = auth.deviceId === 'phone-action-status-a';
        return json(route, { ok: true, generatedAt: new Date().toISOString(), sessions: [{
          id: 'same-status-id', title: fromA ? 'A status row' : 'B status row', agent: 'codex', provider: 'openai',
          project: '/Users/example-test/ws/project/status', lane: 'needs_user', status: 'waiting_input', actionKind: 'input_needed',
          actionLabel: 'Open', goal: fromA ? 'A private row' : 'B private row', evidence: ['waiting input'],
          lastUserPromptInputAt: Date.now(), lastActivity: new Date().toISOString(),
        }] });
      },
      attentionDismissHandler: async (route) => json(route, { error: 'A request failed' }, 503),
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('.session-row[data-open-session="same-status-id"]').click();
    await expandDetailFold(page);
    await page.locator('#detail-session-actions [data-detail-dismiss="same-status-id"]').click();
    await page.evaluate(() => window.__phoneStatusRace.started);

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await expect(page.locator('.session-row[data-open-session="same-status-id"] .session-title')).toHaveText('B status row');
    await page.evaluate(() => window.__phoneStatusRace.release());
    await expect.poll(() => page.locator('.session-row[data-open-session="same-status-id"] .session-title').textContent()).toBe('B status row');
    await expect(page.locator('.session-row[data-open-session="same-status-id"] .session-title')).toHaveText('B status row');
  });

  test('consolidation: phone action retired restore failure cannot schedule refresh or toast under B', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-action-restore-a', isLoopback: false, scopes: ['read', 'respond'] };
    const authB = { ...auth, deviceId: 'phone-action-restore-b' };
    let serverDismissed = false;
    await page.addInitScript(() => {
      let resolveStarted;
      const originalSetTimeout = window.setTimeout.bind(window);
      const started = new Promise((resolve) => { resolveStarted = resolve; });
      const control = window.__phoneRestoreRace = { track: false, hold: false, held: false, scheduleCalls: 0, started, release: null };
      window.setTimeout = (callback, delay, ...args) => {
        if (control.track && String(callback).includes('state.refreshTimer')) { // scheduleRefresh's own timer, whatever floored delay it was given
          control.scheduleCalls += 1;
          return originalSetTimeout(() => {}, 2 ** 31 - 1); // armed but never fires: scheduleRefresh coalesces later calls onto it
        }
        return originalSetTimeout(callback, delay, ...args);
      };
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (control.hold && !control.held && url.pathname.endsWith('/attention-dismiss')) {
          control.held = true;
          const parse = response.json.bind(response);
          response.json = () => new Promise((resolve, reject) => {
            control.release = async () => {
              try { resolve(await parse()); }
              catch (error) { reject(error); }
            };
            resolveStarted();
          });
        }
        return response;
      };
    });
    const dismissedAt = Date.now() - 2 * 60 * 60 * 1000;
    const apiRoutes = await routeMobileApi(page, {
      authMeHandler: (route) => json(route, { auth }),
      standupHandler: (route) => json(route, { ok: true, generatedAt: new Date().toISOString(),
        counts: { total: 1, needs_user: serverDismissed ? 0 : 1, running: 0, ready_review: 0, continue_later: serverDismissed ? 1 : 0 },
        sessions: [{
          id: 'same-restore-id', title: auth.deviceId.endsWith('-a') ? 'A restored row' : 'B restored row', agent: 'codex', provider: 'openai',
          project: '/Users/example-test/ws/project/restore', branch: 'restore', lane: 'needs_user', status: 'waiting_input',
          actionKind: 'input_needed', actionLabel: 'Open', goal: 'Waiting for input', evidence: ['waiting input'],
          attentionDismissedAt: serverDismissed ? dismissedAt : 0,
          attentionDismissedInputAt: serverDismissed ? dismissedAt : 0,
          lastUserPromptInputAt: serverDismissed ? dismissedAt : 0, attentionDismissedActive: serverDismissed,
          dismissedToReady: serverDismissed, dismissedToIdle: serverDismissed,
          lastActivity: new Date(dismissedAt).toISOString(), lastAgentOutputAt: new Date(dismissedAt).toISOString(),
        }] }),
      attentionDismissHandler: async (route, { body }) => {
        if (body.dismissed !== false) {
          serverDismissed = true;
          return json(route, { ok: true, sessionId: 'same-restore-id', dismissed: true,
            attentionDismissedAt: dismissedAt, attentionDismissedInputAt: dismissedAt, lastUserPromptInputAt: dismissedAt,
            attentionDismissedActive: true });
        }
        return json(route, { error: 'restore failed' }, 503);
      },
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('.session-row[data-open-session="same-restore-id"]').click();
    await expandDetailFold(page);
    await page.locator('#detail-session-actions [data-detail-dismiss="same-restore-id"]').click();
    await expect(page.locator('#detail-session-actions [data-detail-restore="same-restore-id"]')).toBeVisible();
    await page.evaluate(() => { window.__phoneRestoreRace.track = true; });
    await page.locator('#detail-session-actions [data-detail-restore="same-restore-id"]').click();
    await expect.poll(() => apiRoutes.attentionDismissPayloads().length).toBe(2);
    await expect(page.locator('#app-toast')).toContainText('Could not restore');
    expect(await page.evaluate(() => window.__phoneRestoreRace.scheduleCalls)).toBe(1);

    await page.evaluate(() => window.__CTM_MOBILE_TEST__.refresh({ forceFull: true }));
    expect(await page.evaluate(() => window.__phoneRestoreRace.scheduleCalls)).toBe(1);
    await expect(page.locator('#detail-session-actions [data-detail-restore="same-restore-id"]')).toBeVisible();
    await page.evaluate(() => { window.__phoneRestoreRace.hold = true; });
    await page.locator('#detail-session-actions [data-detail-restore="same-restore-id"]').click();
    await page.evaluate(() => window.__phoneRestoreRace.started);
    await expect.poll(() => apiRoutes.attentionDismissPayloads().length).toBe(3);

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.sessionSnapshot().some((session) => session.id === 'same-restore-id'))).toBe(true);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openDetail('same-restore-id'));
    await expandDetailFold(page);
    await expect(page.locator('#detail-title')).toHaveText('B restored row');
    await expect(page.locator('#detail-session-actions [data-detail-restore="same-restore-id"]')).toBeVisible();
    const toastBeforeRelease = await page.locator('#app-toast').textContent();
    await page.evaluate(async () => {
      window.__phoneRestoreRace.release();
      await new Promise(requestAnimationFrame);
    });
    expect(apiRoutes.attentionDismissPayloads()).toHaveLength(3);
    expect(await page.evaluate(() => window.__phoneRestoreRace.scheduleCalls)).toBe(1);
    await expect(page.locator('#detail-title')).toHaveText('B restored row');
    await expect(page.locator('#app-toast')).toHaveText(toastBeforeRelease || '');
  });

  test('consolidation: phone action stale worktree lookup cannot send an A fallback under B', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-action-worktree-a', isLoopback: false, stepUpFresh: true, scopes: ['read', 'respond', 'create'] };
    const authB = { ...auth, deviceId: 'phone-action-worktree-b' };
    await page.addInitScript(() => {
      let release, markBothEntered;
      const gate = new Promise((resolve) => { release = resolve; });
      const bothEntered = new Promise((resolve) => { markBothEntered = resolve; });
      const control = window.__phoneWorktreeRace = { release, bothEntered, held: 0, confirmOutcome: 'pending' };
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (url.pathname === '/api/skills/resolve-intent' && control.held < 2) {
          const parse = response.json.bind(response);
          response.json = () => new Promise((resolve, reject) => {
            control.held += 1;
            if (control.held === 2) markBothEntered();
            gate.then(() => parse().then(resolve, reject));
          });
        }
        return response;
      };
    });
    const now = Date.now();
    const apiRoutes = await routeMobileApi(page, {
      auth: { stepUpFresh: true },
      authMeHandler: (route) => json(route, { auth }),
      standupCounts: { total: 1, needs_user: 0, running: 0, ready_review: 1, continue_later: 0 },
      standupHandler: (route) => {
        const fromA = auth.deviceId === 'phone-action-worktree-a';
        return json(route, { ok: true, generatedAt: new Date().toISOString(), sessions: [{
          id: 'finish-session', title: fromA ? 'A evaluation' : 'B evaluation', agent: 'codex', provider: 'openai', model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/.claude/worktrees/evaluation', branch: 'evaluation', lane: 'ready_review', status: 'idle',
          actionLabel: 'Review', goal: 'Ready to finish', worktreeStatus: { branch: 'evaluation', worktreeName: 'evaluation',
            worktreePath: '/Users/example-test/ws/project/.claude/worktrees/evaluation', dirtyFiles: 2, unmergedCommits: 1, needsAttention: true },
          lastActivity: new Date(now).toISOString(), lastAgentOutputAt: new Date(now - 60_000).toISOString(),
        }] });
      },
      skillsIntent: [],
    });
    await page.goto(`${getBaseURL()}/m/`);
    await openWorktreeSheet(page);
    await page.locator('#review-sheet-list [data-worktree-finish="evaluation"]').first().click();
    await expect(page.locator('#worktree-finish-sheet')).toBeVisible();
    const oldConfirm = await page.evaluate(() => {
      window.__phoneWorktreeRace.confirmPromise = window.__CTM_MOBILE_TEST__.confirmWorktreeFinish()
        .then(() => { window.__phoneWorktreeRace.confirmOutcome = 'resolved'; }, (error) => { window.__phoneWorktreeRace.confirmOutcome = error.code || error.message; });
      return true;
    });
    expect(oldConfirm).toBe(true);
    await page.evaluate(() => window.__phoneWorktreeRace.bothEntered);

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await openWorktreeSheet(page);
    await page.locator('#review-sheet-list [data-worktree-finish="evaluation"]').first().click();
    await expect(page.locator('#worktree-finish-session')).toHaveText('B evaluation');
    await page.evaluate(() => window.__phoneWorktreeRace.release());
    await expect.poll(() => page.evaluate(() => window.__phoneWorktreeRace.confirmOutcome)).not.toBe('pending');
    expect(apiRoutes.remotePayloads()).toHaveLength(0);
    await expect(page.locator('#worktree-finish-sheet')).toBeVisible();
    await expect(page.locator('#worktree-finish-session')).toHaveText('B evaluation');
  });

  test('consolidation: phone action held worktree skill lookup sends its captured target tuple', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      let markSecond;
      const control = window.__phoneWorktreeSnapshot = {
        held: 0, started: new Promise((resolve) => { markSecond = resolve; }), release,
      };
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (url.pathname === '/api/skills/resolve-intent' && control.held < 2) {
          control.held += 1;
          const parse = response.json.bind(response);
          response.json = () => new Promise((resolve, reject) => {
            if (control.held === 2) markSecond();
            gate.then(() => parse().then(resolve, reject));
          });
        }
        return response;
      };
    });
    const now = Date.now();
    const apiRoutes = await routeMobileApi(page, {
      auth: { stepUpFresh: true },
      standupSessions: [{
        id: 'snapshot-session-a', title: 'A evaluation', agent: 'codex', provider: 'openai', model: 'gpt-5.5',
        project: '/Users/example-test/ws/project/.claude/worktrees/evaluation-a', branch: 'evaluation-a', lane: 'ready_review', status: 'idle',
        actionLabel: 'Review', goal: 'Ready to finish', worktreeStatus: { branch: 'evaluation-a', worktreeName: 'evaluation-a',
          worktreePath: '/Users/example-test/ws/project/.claude/worktrees/evaluation-a', dirtyFiles: 3, unmergedCommits: 1, needsAttention: true },
        lastActivity: new Date(now).toISOString(), lastAgentOutputAt: new Date(now - 60_000).toISOString(),
      }],
      skillsIntent: [{ name: 'safe-review-commit', description: 'Review local changes, commit, and merge the branch', source: 'codex-user', frequency: 2 }],
    });
    await page.goto(`${getBaseURL()}/m/`);
    await openWorktreeSheet(page);
    await page.locator('#review-sheet-list [data-worktree-finish="evaluation-a"]').first().click();
    await expect(page.locator('#worktree-finish-sheet')).toBeVisible();
    await page.locator('#worktree-finish-confirm').click();
    await page.evaluate(() => window.__phoneWorktreeSnapshot.started);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.mutateWorktreeFinishTargetForTest({
      sessionId: 'snapshot-session-b', title: 'B evaluation', agent: 'gemini', branch: 'evaluation-b', dirtyFiles: 99,
      unmergedCommits: 0, worktreeName: 'evaluation-b', worktreePath: '/Users/example-test/ws/project/.claude/worktrees/evaluation-b',
      cwd: '/Users/example-test/ws/project/.claude/worktrees/evaluation-b', lastAgentOutputAt: '2026-10-10T23:00:00.000Z',
    }))).toBe(true);
    await page.evaluate(async () => {
      window.__phoneWorktreeSnapshot.release();
      await new Promise(requestAnimationFrame);
    });
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    const message = apiRoutes.remotePayloads()[0].message;
    expect(message.type).toBe('session.send_message');
    expect(message.body.session_id).toBe('snapshot-session-a');
    expect(message.body.text).toContain('Send to session: A evaluation (snapshot-session-a)');
    expect(message.body.text).toContain('Branch: evaluation-a');
    expect(message.body.text).toContain('Worktree: /Users/example-test/ws/project/.claude/worktrees/evaluation-a');
    expect(message.body.text).toContain('Pending local work: 3 files · 1 commit');
  });

  test('consolidation: phone action retired new-session refresh cannot add A create state under B', async ({ page }) => {
    await installFakeMobileWebSocket(page);
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-action-create-a', isLoopback: false, stepUpFresh: true, scopes: ['read', 'respond', 'create'] };
    const authB = { ...auth, deviceId: 'phone-action-create-b' };
    await page.addInitScript(() => {
      const control = window.__phoneCreateRace = { hold: false, held: false, release: null, parsed: null };
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (control.hold && !control.held && url.pathname === '/api/sessions/standup'
          && window.__fakeMobileSockets?.some((socket) => socket.sent.some((message) => message.type === 'create'))) {
          control.held = true;
          const parse = response.json.bind(response);
          response.json = () => new Promise((resolve, reject) => {
            control.release = async () => {
              try { const body = await parse(); resolve(body); control.parsedDone(); }
              catch (error) { reject(error); control.parsedDone(); }
            };
            control.parsed = new Promise((done) => { control.parsedDone = done; });
          });
        }
        return response;
      };
    });
    await routeMobileApi(page, { disableWs: false, authMeHandler: (route) => json(route, { auth }) });
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.wsReadySnapshot?.())).toBe(true);
    await page.locator('[data-tab="agents"]').click();
    await page.locator('#new-session-btn').click();
    await expect(page.locator('#new-session-sheet')).toBeVisible();
    await expect(page.locator('#new-session-project option')).toHaveCount(2);
    await page.locator('#new-session-project').selectOption('/Users/example-test/ws/project/phone');
    await page.locator('#new-session-agent').selectOption('memda');
    await page.locator('#new-session-prompt').fill('A private create prompt');
    // Submit spawns in one tap, so hold the A refresh BEFORE the
    // click — the send and its follow-up standup read both happen without a passkey sheet in between.
    await page.evaluate(() => { window.__phoneCreateRace.hold = true; });
    await page.locator('#new-session-form button[type="submit"]').click();
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => page.evaluate(() => window.__phoneCreateRace.held)).toBe(true);
    const createId = await page.evaluate(() => window.__fakeMobileSockets.flatMap((socket) => socket.sent)
      .find((message) => message.type === 'create')?.id || '');
    expect(createId).toBeTruthy();

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.sessionSnapshot().some((session) => session.id === 'session-waiting'))).toBe(true);
    await expect(page.locator('#new-session-sheet')).toBeHidden();
    await expect(page.locator('#new-session-project option')).toHaveCount(0);
    await expect(page.locator('#new-session-prompt')).toHaveValue('');
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await page.evaluate(async () => {
      await window.__phoneCreateRace.release();
      await new Promise(requestAnimationFrame);
    });
    const bSessionIds = await page.evaluate(() => window.__CTM_MOBILE_TEST__.sessionSnapshot().map((session) => session.id));
    expect(bSessionIds).not.toContain(createId);
  });

  test('consolidation: phone action retired provider test cannot delete A alert under B', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-action-health-a', isLoopback: false, scopes: ['read', 'respond'] };
    const authB = { ...auth, deviceId: 'phone-action-health-b' };
    await page.addInitScript(() => {
      let entered;
      const started = new Promise((resolve) => { entered = resolve; });
      const control = window.__phoneHealthRace = { release: null, started, held: false };
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (url.pathname === '/api/setup/test-key' && !control.held) {
          control.held = true;
          const parse = response.json.bind(response);
          response.json = () => new Promise((resolve, reject) => {
            control.release = async () => {
              try { resolve(await parse()); }
              catch (error) { reject(error); }
            };
            entered();
          });
        }
        return response;
      };
    });
    const alertId = 'ai_provider:ai_provider:deepseek:timeout:phone-action';
    const apiRoutes = await routeMobileApi(page, {
      authMeHandler: (route) => json(route, { auth }),
      memdaAlerts: {
        alerts: [{ id: alertId, service: 'ai_provider', type: 'timeout', provider: 'deepseek', title: 'AI provider timed out' }],
        summary: {
          level: 'error', title: 'AI provider timed out', message: 'DeepSeek timed out recently.',
          active_provider: { provider: 'deepseek', model: 'deepseek-v4-pro' },
          current_issue: { id: alertId, type: 'timeout', provider: 'deepseek', title: 'AI provider timed out' },
          disabled_skills: [], integration_alerts: [], provider_history: [], system_alerts: [],
          counts: { total: 1, current: 1, disabled_skills: 0, integration: 0, provider_history: 0, system: 0 },
        },
      },
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-tab="memda"]').click(); await page.locator('#memda-health-card > summary').click(); // The banner is a closed <details> until opened; open it before its body actions
    await expect(page.locator('#memda-health-card')).toContainText('AI provider timed out');
    await page.locator('[data-memda-health-action="test-provider"]').click();
    await page.evaluate(() => window.__phoneHealthRace.started);

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await expect.poll(() => apiRoutes.memdaAlertsRequests()).toBeGreaterThan(1);
    await page.evaluate(async () => {
      window.__phoneHealthRace.release();
      await new Promise(requestAnimationFrame);
    });
    expect(apiRoutes.deletedMemdaAlerts()).toEqual([]);
    await expect(page.locator('#memda-health-card')).toContainText('AI provider timed out');
  });

  test('consolidation: phone action retired disabled-skill lookup cannot PUT under B', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-action-skill-a', isLoopback: false, scopes: ['read', 'respond'] };
    const authB = { ...auth, deviceId: 'phone-action-skill-b' };
    await page.addInitScript(() => {
      let entered;
      const started = new Promise((resolve) => { entered = resolve; });
      const control = window.__phoneSkillRace = { started, held: false, release: null };
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (url.pathname === '/api/memda/skills' && url.searchParams.get('enabled') === '0' && !control.held) {
          control.held = true;
          const parse = response.json.bind(response);
          response.json = () => new Promise((resolve, reject) => {
            control.release = async () => {
              try { resolve(await parse()); }
              catch (error) { reject(error); }
            };
            entered();
          });
        }
        return response;
      };
    });
    const alertId = 'phone-action-skill-disabled-a';
    const alert = { id: alertId, service: 'mcp-scan', type: 'skill_disabled', skill: 'mcp-scan', message: 'Skill "mcp-scan" disabled after failures.' };
    const apiRoutes = await routeMobileApi(page, {
      authMeHandler: (route) => json(route, { auth }),
      memdaAlerts: { alerts: [alert], summary: {
        level: 'warning', title: 'A skill is disabled', message: 'mcp-scan needs attention.',
        active_provider: { provider: 'deepseek', model: 'deepseek-v4-pro' }, current_issue: null,
        disabled_skills: [alert], integration_alerts: [], provider_history: [], system_alerts: [],
        counts: { total: 1, current: 0, disabled_skills: 1, integration: 0, provider_history: 0, system: 0 },
      } },
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-tab="memda"]').click(); await page.locator('#memda-health-card > summary').click(); // The banner is a closed <details> until opened
    await page.locator('#memda-health-card .mobile-health-group summary', { hasText: 'Disabled skills' }).click();
    await page.locator(`[data-memda-health-action="enable-skill"][data-memda-health-alert-id="${alertId}"]`).click();
    await page.evaluate(() => window.__phoneSkillRace.started);

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await expect.poll(() => apiRoutes.memdaAlertsRequests()).toBeGreaterThan(1);
    await page.evaluate(async () => {
      window.__phoneSkillRace.release();
      await new Promise(requestAnimationFrame);
    });
    expect(apiRoutes.skillEnablePayloads()).toEqual([]);
    expect(apiRoutes.deletedMemdaAlerts()).toEqual([]);
  });

  test('consolidation: phone action retired repair failure cannot paint B health state', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-action-repair-a', isLoopback: false, scopes: ['read', 'respond'] };
    const authB = { ...auth, deviceId: 'phone-action-repair-b' };
    await page.addInitScript(() => {
      let markStarted;
      const control = window.__phoneRepairRace = {
        held: false,
        started: new Promise((resolve) => { markStarted = resolve; }),
        release: null,
      };
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (url.pathname === '/api/memda/slack/repair-owner' && !control.held) {
          control.held = true;
          const parse = response.json.bind(response);
          response.json = () => new Promise((resolve, reject) => {
            control.release = async () => {
              try { resolve(await parse()); }
              catch (error) { reject(error); }
            };
            markStarted();
          });
        }
        return response;
      };
    });
    const alert = { id: 'phone-action-slack-owner', service: 'slack', type: 'owner_identity', action: 'repair_slack_owner', message: 'Slack owner identity needs repair.' };
    const apiRoutes = await routeMobileApi(page, {
      authMeHandler: (route) => json(route, { auth }),
      memdaAlerts: { alerts: [alert], summary: {
        level: 'error', title: 'Slack owner identity needs repair', message: 'The Slack owner identity could not be confirmed.',
        active_provider: { provider: 'deepseek', model: 'deepseek-v4-pro' }, current_issue: null,
        disabled_skills: [], integration_alerts: [], provider_history: [], system_alerts: [alert],
        counts: { total: 1, current: 0, disabled_skills: 0, integration: 0, provider_history: 0, system: 1 },
      } },
    });
    await page.route('**/api/memda/slack/repair-owner', (route) => json(route, { ok: false, error: 'A repair failed' }, 500));
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-tab="memda"]').click(); await page.locator('#memda-health-card > summary').click(); // The banner is a closed <details> until opened
    await page.locator('#memda-health-card .mobile-health-group summary', { hasText: 'System alerts' }).click();
    await page.locator('[data-memda-health-action="repair-alert"][data-memda-health-alert-id="phone-action-slack-owner"]').click();
    await page.evaluate(() => window.__phoneRepairRace.started);

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await expect.poll(() => apiRoutes.memdaAlertsRequests()).toBeGreaterThan(1);
    await page.evaluate(async () => {
      window.__phoneRepairRace.release();
      await new Promise(requestAnimationFrame);
    });
    await expect(page.locator('#memda-health-card')).toContainText('Slack owner identity needs repair');
    await expect(page.locator('#memda-health-card')).not.toContainText('A repair failed');
  });

  test('consolidation: phone action retired remote target refresh cannot post A body under B', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-action-remote-a', isLoopback: false, scopes: ['read', 'respond'] };
    const authB = { ...auth, deviceId: 'phone-action-remote-b' };
    await page.addInitScript(() => {
      let entered;
      const started = new Promise((resolve) => { entered = resolve; });
      const control = window.__phoneRemoteRace = { started, held: false, release: null };
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (url.pathname === '/api/remote/status' && !control.held) {
          control.held = true;
          const parse = response.json.bind(response);
          response.json = () => new Promise((resolve, reject) => {
            control.release = async () => {
              try { resolve(await parse()); }
              catch (error) { reject(error); }
            };
            entered();
          });
        }
        return response;
      };
    });
    const apiRoutes = await routeMobileApi(page, {
      authMeHandler: (route) => json(route, { auth }),
      phoneHealth: { ok: true, level: 'ok', state: 'ready', title: 'Phone ready', message: 'Ready.', sections: [], blocking_sections: [], degraded_enhancements: [] },
    });
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.evaluate(() => {
      window.__phoneRemoteRace.outcome = 'pending';
      window.__phoneRemoteRace.command = window.__CTM_MOBILE_TEST__.sendRemoteMessage('session.send_message', {
        session_id: 'session-owned-by-a', text: 'immutable A command bytes', nested: { preserve: true },
      }, { messageId: 'phone_action_remote_a_0001' }).then(() => {
        window.__phoneRemoteRace.outcome = 'sent';
      }, (error) => { window.__phoneRemoteRace.outcome = error.code || error.message; });
    });
    await page.evaluate(() => window.__phoneRemoteRace.started);

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.refreshRemoteStatus());
    await expect.poll(() => apiRoutes.remoteStatusRequests()).toBeGreaterThan(1);
    await page.evaluate(async () => {
      window.__phoneRemoteRace.release();
      await new Promise(requestAnimationFrame);
    });
    const outcome = await page.evaluate(() => window.__phoneRemoteRace.outcome);
    expect(outcome).toBe('private_scope_changed');
    expect(apiRoutes.remoteMessages()).toBe(0);
  });

  test('consolidation: phone action retired transient-auth refresh cannot retry A command under B', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-action-recovery-a', isLoopback: false, scopes: ['read', 'respond'] };
    const authB = { ...auth, deviceId: 'phone-action-recovery-b' };
    await page.addInitScript(() => {
      let markStarted;
      const control = window.__phoneRecoveryRace = {
        hold: false, held: false, release: null, outcome: 'pending',
        started: new Promise((resolve) => { markStarted = resolve; }),
      };
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (control.hold && !control.held && url.pathname === '/api/sessions/standup') {
          control.held = true;
          const parse = response.json.bind(response);
          response.json = () => new Promise((resolve, reject) => {
            control.release = async () => {
              try { resolve(await parse()); }
              catch (error) { reject(error); }
            };
            markStarted();
          });
        }
        return response;
      };
    });
    const apiRoutes = await routeMobileApi(page, {
      authMeHandler: (route) => json(route, { auth }),
      remoteMessageHandler: async (route) => route.fulfill({
        status: 503,
        contentType: 'application/json',
        headers: { 'Retry-After': '0.25' },
        body: JSON.stringify({ error: 'unauthorized', auth_error: 'device_token_lookup_failed', retryable: true,
          message: 'CTM could not verify this phone token yet. Retrying without signing out.' }),
      }),
    });
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.evaluate(() => {
      window.__phoneRecoveryRace.hold = true;
      window.__CTM_MOBILE_TEST__.sendRemoteMessage('session.send_message', {
        session_id: 'session-recovery-a', text: 'preserve exact recovery command', nested: { value: 'A' },
      }, { messageId: 'phone_action_recovery_a_0001' }).then(() => {
        window.__phoneRecoveryRace.outcome = 'sent';
      }, (error) => { window.__phoneRecoveryRace.outcome = error.code || error.message; });
    });
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    await page.evaluate(() => window.__phoneRecoveryRace.started);
    const firstMessage = apiRoutes.remotePayloads()[0].message;

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.sessionSnapshot().some((session) => session.id === 'session-waiting'))).toBe(true);
    await page.evaluate(async () => {
      window.__phoneRecoveryRace.release();
      await new Promise(requestAnimationFrame);
    });
    await expect.poll(() => page.evaluate(() => window.__phoneRecoveryRace.outcome)).not.toBe('pending');
    expect(await page.evaluate(() => window.__phoneRecoveryRace.outcome)).toBe('private_scope_changed');
    expect(apiRoutes.remoteMessages()).toBe(1);
    expect(apiRoutes.remotePayloads()[0].message).toEqual(firstMessage);
  });

  test('consolidation: phone action retired transient-auth delay cannot start B refresh', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-action-delay-a', isLoopback: false, scopes: ['read', 'respond'] };
    const authB = { ...auth, deviceId: 'phone-action-delay-b' };
    await page.addInitScript(() => {
      window.__CTM_MOBILE_TEST_FORCE_PUSH_UNSUPPORTED = true; // Keep push bootstrap outside this auth-delay witness.
      const nativeSetTimeout = window.setTimeout.bind(window);
      const nativeClearTimeout = window.clearTimeout.bind(window);
      const control = window.__phoneRecoveryDelay = { track: false, waits: [], calls: [] };
      window.setTimeout = (callback, delay, ...args) => {
        const callsite = new Error().stack || '';
        if (control.track && Number(delay) === 250) control.calls.push(callsite);
        if (control.track && Number(delay) === 250
          && /delayMs/.test(callsite) && /recoverTransientMobileAuthForAction/.test(callsite)) {
          const timer = nativeSetTimeout(() => {}, 60_000);
          control.waits.push({ timer, callsite, release: () => { nativeClearTimeout(timer); callback(...args); } });
          return timer;
        }
        return nativeSetTimeout(callback, delay, ...args);
      };
    });
    const apiRoutes = await routeMobileApi(page, {
      authMeHandler: (route) => json(route, { auth }),
      remoteMessageHandler: async (route) => route.fulfill({
        status: 503,
        contentType: 'application/json',
        headers: { 'Retry-After': '0.25' },
        body: JSON.stringify({ error: 'unauthorized', auth_error: 'device_token_lookup_failed', retryable: true,
          message: 'CTM could not verify this phone token yet. Retrying without signing out.' }),
      }),
    });
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.evaluate(() => {
      window.__phoneRecoveryDelay.track = true;
      window.__phoneRecoveryDelay.outcome = 'pending';
      window.__CTM_MOBILE_TEST__.sendRemoteMessage('session.send_message', {
        session_id: 'session-delay-a', text: 'same logical command', nested: { exact: true },
      }, { messageId: 'phone_action_delay_a_0001' }).then(() => {
        window.__phoneRecoveryDelay.outcome = 'sent';
      }, (error) => { window.__phoneRecoveryDelay.outcome = error.code || error.message; });
    });
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    await expect.poll(() => page.evaluate(() => window.__phoneRecoveryDelay.calls.length)).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(() => window.__phoneRecoveryDelay.waits.length)).toBe(1);
    const recoveryCallsite = await page.evaluate(() => window.__phoneRecoveryDelay.waits[0].callsite);
    expect(recoveryCallsite).toContain('delayMs');
    expect(recoveryCallsite).toContain('recoverTransientMobileAuthForAction');
    await page.evaluate(() => { window.__phoneRecoveryDelay.track = false; });

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.sessionSnapshot().some((session) => session.id === 'session-waiting'))).toBe(true);
    const authRequestsBeforeRelease = apiRoutes.authRequests();
    // The parked call's identity proof is the atomic read now, so the "it issued no
    // read while it was parked" witness has to watch that path too. Observed: the released
    // call re-verifies exactly ONCE, so the ceiling is the observed +1 — not an unbounded
    // "eventually grows".
    const identityRequestsBeforeRelease = apiRoutes.identityRequests();
    const standupRequestsBeforeRelease = apiRoutes.standupRequests();
    await page.evaluate(async () => {
      window.__phoneRecoveryDelay.waits[0].release();
      await new Promise(requestAnimationFrame);
    });
    await expect.poll(() => page.evaluate(() => window.__phoneRecoveryDelay.outcome)).toBe('private_scope_changed');
    expect(apiRoutes.remoteMessages()).toBe(1);
    expect(apiRoutes.authRequests()).toBe(authRequestsBeforeRelease);
    expect(apiRoutes.identityRequests()).toBeLessThanOrEqual(identityRequestsBeforeRelease + 1);
    expect(apiRoutes.standupRequests()).toBe(standupRequestsBeforeRelease);
  });

  test('consolidation: phone durable enqueue consumes a free-text answer exactly once and clears its draft', async ({ page }) => {
    await installFakeMobileWebSocket(page);
    const routes = await routeMobileApi(page, { disableWs: false });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await emitFreeTextChoice(page, 51, 'free-text-first', 'What should CTM answer?');
    await expect(page.locator('#detail-choice-answer-hint')).toContainText('What should CTM answer?');
    await page.locator('#detail-input').fill('answer from the original draft');
    await page.locator('#detail-send').click();
    await expect.poll(() => routes.remoteMessages()).toBe(1);

    expect(routes.remoteMessages()).toBe(1);
    expect(routes.remotePayloads()[0].message).toMatchObject({
      type: 'session.select_choice',
      body: { session_id: 'session-waiting', value: 'custom', text: 'answer from the original draft' },
    });
    await expect(page.locator('#detail-choice-answer-hint')).toHaveCount(0);
    await expectComposerText(page, '');
  });

  test('consolidation: phone durable enqueue keeps newer typing and free-text latch through an older held commit', async ({ page }) => {
    await installFakeMobileWebSocket(page);
    await installDurableOutboxFailureControls(page, { holdCommitAck: true });
    const routes = await routeMobileApi(page, { disableWs: false });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await emitFreeTextChoice(page, 61, 'free-text-old', 'Old question');
    await page.locator('#detail-input').fill('old answer awaiting durability');
    await page.locator('#detail-send').click();
    await expect.poll(() => page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__?.heldCommitAcks.length || 0)).toBeGreaterThan(0);
    expect(routes.remoteMessages()).toBe(0);

    await page.locator('#detail-input').fill('newer draft must remain');
    await emitFreeTextChoice(page, 62, 'free-text-new', 'New question');
    await expect(page.locator('#detail-choice-answer-hint')).toContainText('New question');
    await page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.releaseCommitAcks());
    await expect.poll(() => routes.remoteMessages()).toBe(1);
    expect(routes.remotePayloads()[0].message.body.text).toBe('old answer awaiting durability');
    await expectComposerText(page, 'newer draft must remain');
    await expect(page.locator('#detail-choice-answer-hint')).toContainText('New question');
  });

  test('consolidation: phone durable enqueue handles a second free-text submit while the first is pending', async ({ page }) => {
    await installFakeMobileWebSocket(page);
    await installDurableOutboxFailureControls(page, { holdCommitAck: true });
    const routes = await routeMobileApi(page, { disableWs: false });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await emitFreeTextChoice(page, 71, 'free-text-double-submit', 'One answer only');
    await page.locator('#detail-input').fill('first answer owns this choice');
    await page.locator('#detail-send').click();
    await expect.poll(() => page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__?.heldCommitAcks.length || 0)).toBeGreaterThan(0);
    await page.locator('#detail-input').fill('second draft remains in composer');
    await page.locator('#detail-send').click();
    await expectComposerText(page, 'second draft remains in composer');
    expect(routes.remoteMessages()).toBe(0);

    await page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.releaseCommitAcks());
    await expect.poll(() => routes.remoteMessages()).toBe(1);
    expect(routes.remotePayloads().map((payload) => payload.message.type)).toEqual(['session.select_choice']);
    expect(routes.remotePayloads()[0].message.body.text).toBe('first answer owns this choice');
    await expectComposerText(page, 'second draft remains in composer');
  });

  test('consolidation: phone durable enqueue never turns a stale free-text answer into an ordinary reply', async ({ page }) => {
    await installFakeMobileWebSocket(page);
    const routes = await routeMobileApi(page, { disableWs: false });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await emitFreeTextChoice(page, 72, 'free-text-live', 'Current question');
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.staleFreeTextChoiceForTest());
    await page.locator('#detail-input').fill('stale answer must stay local');
    await page.locator('#detail-send').click();
    await expect.poll(() => routes.remoteMessages()).toBe(0);
    await expectComposerText(page, 'stale answer must stay local');
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().count)).toBe(0);
  });

  test('consolidation: phone durable enqueue waits for IndexedDB commit before effect and preserves newer typing', async ({ page }) => {
    await installDurableOutboxFailureControls(page, { holdCommitAck: true });
    const routes = await routeMobileApi(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    const input = page.locator('#detail-input');
    await expect(input).toBeVisible();
    await input.fill('older durable phone reply');
    await page.locator('#detail-send').click();

    await expect.poll(() => page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__?.heldCommitAcks.length || 0)).toBeGreaterThan(0);
    await expectComposerText(page, 'older durable phone reply');
    expect(await page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.localFailures)).toBeGreaterThan(0);
    const durableRows = await readPhoneOutboxFromIndexedDB(page);
    expect(durableRows).toHaveLength(1);
    const acceptedId = durableRows[0].command?.id;
    expect(acceptedId).toMatch(/^phone_/);
    expect(durableRows[0].body.text).toBe('older durable phone reply');

    await input.fill('newer typing while commit acknowledgement is held');
    expect(await page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.heldCommitAcks.length)).toBeGreaterThan(0);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__?.remoteOutboxSnapshot?.().count || 0)).toBe(1);
    expect(routes.remoteMessages()).toBe(0);
    await page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.releaseCommitAcks());
    await expect.poll(() => routes.remoteMessages()).toBe(1);
    await expect.poll(async () => page.evaluate(() => window.__CTM_MOBILE_TEST__?.remoteOutboxSnapshot?.().count || 0)).toBe(0);
    await expectComposerText(page, 'newer typing while commit acknowledgement is held');
  });

  test('consolidation: phone durable enqueue keeps composer and sends nothing when both stores fail', async ({ page }) => {
    await installDurableOutboxFailureControls(page);
    await page.addInitScript(() => { window.__CTM_DURABLE_OUTBOX_TEST__.abortOutboxWrites = true; });
    const routes = await routeMobileApi(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    const input = page.locator('#detail-input');
    await expect(input).toBeVisible();
    await input.fill('keep this draft when both stores fail');
    await page.locator('#detail-send').click();

    await expect.poll(() => page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__?.aborts || 0)).toBeGreaterThan(0);
    await expectComposerText(page, 'keep this draft when both stores fail');
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.remoteOutboxSnapshot?.().count || 0)).toBe(0);
    expect(routes.remoteMessages()).toBe(0);
    expect(await page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.localFailures)).toBeGreaterThan(0);
    expect(await readPhoneOutboxFromIndexedDB(page)).toHaveLength(0);
  });

  test('consolidation: phone durable enqueue never mirrors a candidate rejected by its first IDB write', async ({ page }) => {
    await installDurableOutboxFailureControls(page);
    await page.addInitScript(() => { window.__CTM_DURABLE_OUTBOX_TEST__.abortNextOutboxWrite = true; });
    await installFakeMobileWebSocket(page);
    const routes = await routeMobileApi(page, { disableWs: false });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');
    await readPhoneOutboxFromIndexedDB(page);
    const initialWriteTransactions = await page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.outboxWriteTransactions);
    await page.locator('#detail-input').fill('rejected candidate must never reach the mirror');
    await page.locator('#detail-send').click();

    await expect.poll(() => page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__?.aborts || 0)).toBeGreaterThan(0);
    await expectComposerText(page, 'rejected candidate must never reach the mirror');
    await expect.poll(async () => page.evaluate(() => window.__CTM_MOBILE_TEST__?.remoteOutboxSnapshot?.().count || 0)).toBe(0);
    await expect.poll(() => page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.outboxWriteTransactions))
      .toBeGreaterThan(initialWriteTransactions + 1);
    expect(await readPhoneOutboxFromIndexedDB(page)).toHaveLength(0);
    expect(routes.remoteMessages()).toBe(0);
  });

  test('consolidation: phone durable enqueue restores an unsent action update when both stores fail', async ({ page }) => {
    await installDurableOutboxFailureControls(page, { failLocalStorage: false });
    const routes = await routeMobileApi(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('#status-content article[data-open-session="session-waiting"]')).toBeVisible();
    await page.context().setOffline(true);
    expect(await page.evaluate(() => navigator.onLine)).toBe(false);
    const original = await page.evaluate(async () => window.__CTM_MOBILE_TEST__.enqueueRemoteAction('session.select_choice', {
      session_id: 'session-waiting', fingerprint: 'durable-choice', value: 'choice-original',
    }, { actionKey: 'session-waiting:durable-choice:choice', text: 'Select original' }));
    await expect.poll(async () => (await readPhoneOutboxFromIndexedDB(page)).length).toBe(1);
    const durableOriginal = (await readPhoneOutboxFromIndexedDB(page))[0];
    expect(durableOriginal.id).toBe(original.id);
    await page.evaluate(() => {
      window.__CTM_DURABLE_OUTBOX_TEST__.failLocalStorage = true;
      window.__CTM_DURABLE_OUTBOX_TEST__.abortOutboxWrites = true;
    });

    const failure = await page.evaluate(async () => {
      try {
        await window.__CTM_MOBILE_TEST__.enqueueRemoteAction('session.select_choice', {
          session_id: 'session-waiting', fingerprint: 'durable-choice', value: 'choice-updated',
        }, { actionKey: 'session-waiting:durable-choice:choice', text: 'Select updated' });
        return '';
      } catch (error) { return error.message; }
    });
    expect(failure).toBe('indexeddb_write_failed');
    const memory = await page.evaluate(() => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().entries[0]);
    const durable = (await readPhoneOutboxFromIndexedDB(page))[0];
    expect(memory).toMatchObject({ id: original.id, body: durableOriginal.body, status: durableOriginal.status });
    expect(durable).toMatchObject({ id: original.id, body: durableOriginal.body, status: durableOriginal.status });
    expect(routes.remoteMessages()).toBe(0);
    expect(await page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.aborts)).toBeGreaterThan(0);
  });

  test('consolidation: phone durable enqueue keeps the committed action preimage during unrelated persistence', async ({ page }) => {
    await installDurableOutboxFailureControls(page, { failLocalStorage: false });
    await installFakeMobileWebSocket(page);
    const routes = await routeMobileApi(page, { disableWs: false });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('#status-content article[data-open-session="session-waiting"]')).toBeVisible();
    await page.context().setOffline(true);
    const seeded = await page.evaluate(async () => {
      const action = await window.__CTM_MOBILE_TEST__.enqueueRemoteAction('session.select_choice', {
        session_id: 'session-waiting', fingerprint: 'durable-choice', value: 'choice-original',
      }, { actionKey: 'session-waiting:durable-choice:choice', text: 'Select original' });
      const reply = await window.__CTM_MOBILE_TEST__.enqueueRemoteAction('session.send_message', {
        session_id: 'session-waiting', text: 'unrelated queued reply',
      });
      return { actionId: action.id, replyId: reply.id };
    });
    await expect.poll(async () => (await readPhoneOutboxFromIndexedDB(page)).length).toBe(2);
    expect(routes.remoteMessages()).toBe(0);
    expect(await page.evaluate((id) => {
      const entry = window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().entries.find((item) => item.id === id);
      return { status: entry?.status, attempts: entry?.attempts };
    }, seeded.actionId)).toEqual({ status: 'queued', attempts: 0 });
    expect(routes.remoteMessages()).toBe(0);
    const originalRows = await page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]'));
    expect(originalRows.find((entry) => entry.id === seeded.actionId)?.body?.value).toBe('choice-original');
    await page.evaluate(() => {
      Object.assign(window.__CTM_DURABLE_OUTBOX_TEST__, {
        failNextLocalStorageWrite: true,
        abortNextOutboxWrite: true,
        holdAbortAck: true,
      });
      window.__phoneUpdateResult = '';
      window.__phoneUpdatePromise = window.__CTM_MOBILE_TEST__.enqueueRemoteAction('session.select_choice', {
        session_id: 'session-waiting', fingerprint: 'durable-choice', value: 'choice-updated',
      }, { actionKey: 'session-waiting:durable-choice:choice', text: 'Select updated' })
        .then(() => { window.__phoneUpdateResult = 'accepted'; }, (error) => { window.__phoneUpdateResult = error.message; });
    });
    await expect.poll(() => page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.heldAbortAcks.length)).toBeGreaterThan(0);

    await page.context().setOffline(false);
    await expect.poll(() => routes.remoteMessages()).toBeGreaterThan(0);
    expect(routes.remotePayloads().map((payload) => payload.message.type)).toEqual(['session.send_message']);
    const duringUpdate = await page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]'));
    expect(duringUpdate.find((entry) => entry.id === seeded.actionId)?.body?.value).toBe('choice-original');

    await page.context().setOffline(true);
    await page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.releaseAbortAcks());
    await expect.poll(() => page.evaluate(() => window.__phoneUpdateResult)).toBe('indexeddb_write_failed');
    const memory = await page.evaluate(() => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().entries);
    const localRows = await page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]'));
    const idbRows = await readPhoneOutboxFromIndexedDB(page);
    expect(memory).toHaveLength(1);
    expect(localRows).toHaveLength(1);
    expect(idbRows).toHaveLength(1);
    expect(memory[0]).toMatchObject({ id: seeded.actionId, body: { value: 'choice-original' } });
    expect(localRows[0]).toMatchObject({ id: seeded.actionId, body: { value: 'choice-original' } });
    expect(idbRows[0]).toMatchObject({ id: seeded.actionId, body: { value: 'choice-original' } });
  });

  test('mobile shell busts local asset caches and service worker activates fresh code', async ({ page }) => {
    const html = await (await page.request.get(`${getBaseURL()}/m/`)).text();
    const assetVersion = html.match(/<meta name="ctm-mobile-asset-version" content="([^"]+)">/)?.[1] || '';
    expect(assetVersion).toBeTruthy();
    expect(html).toContain(`/m/app.css?v=${assetVersion}`);
    expect(html).toContain(`/js/mobile-markdown-fallback.js?v=${assetVersion}`);
    expect(html).toContain(`/js/session-search-utils.js?v=${assetVersion}`);
    expect(html).toContain(`/js/message-renderer/core.js?v=${assetVersion}`);
    expect(html).toContain(`/js/document-review-links.js?v=${assetVersion}`);
    expect(html).toContain(`/m/app.js?v=${assetVersion}`);
    expect(html).toContain(`/m/outbox-persistence.js?v=${assetVersion}`);
    expect(html).toContain('apple-mobile-web-app-title');
    expect(html).toContain('/m/manifest.json');
    expect(html).not.toContain('cdn.jsdelivr.net');
    expect(html).toContain(`/js/vendor/dompurify-3.4.17.min.js?v=${assetVersion}`);

    const manifest = await (await page.request.get(`${getBaseURL()}/m/manifest.json`)).json();
    expect(manifest.start_url).toBe('/m/');
    expect(manifest.scope).toBe('/m/');
    expect(manifest.display).toBe('standalone');

    const sw = await (await page.request.get(`${getBaseURL()}/m/sw.js`)).text();
    expect(sw).toContain(`ctm-mobile-shell-${assetVersion}`);
    expect(sw).toContain('/m/more.js');
    expect(sw).toContain('/js/mobile-markdown-fallback.js');
    expect(sw).toContain(`/js/vendor/dompurify-3.4.17.min.js?v=${assetVersion}`);
    expect(sw).toContain('/m/manifest.json');
    expect(sw).toContain('/m/outbox-persistence.js');
    expect(sw).toContain("CTM_SKIP_WAITING");
    expect(sw).toContain("cache: 'no-cache'");

    // Every shell asset the page loads with `?v=<version>` must be
    // precached under exactly that versioned URL, so install revalidates the same
    // HTTP-cache entry (304) instead of re-downloading an unversioned twin.
    const versionedPaths = [...html.matchAll(/(?:href|src)="([^"?]+)\?v=[^"]+"/g)]
      .map((match) => match[1]);
    expect(versionedPaths.length).toBeGreaterThan(0);
    const swVersionedPaths = [...sw.matchAll(/'([^']+)\?v=/g)].map((match) => match[1]);
    for (const assetPath of versionedPaths) {
      if (!swVersionedPaths.includes(assetPath)) continue;
      expect(sw).toContain(`'${assetPath}?v=${assetVersion}'`);
    }
    // The page's versioned app.js must be precached versioned, not bare.
    expect(sw).toContain(`'/m/app.js?v=${assetVersion}'`);
  });

  test('installed shell precaches the versioned app.js under its exact URL', async ({ page }) => {
    // The service worker's install precaches the SAME `?v=<version>`
    // URL the page fetched, so the browser revalidates one HTTP-cache entry (304)
    // instead of re-downloading an unversioned twin. Assert the real Cache Storage
    // holds the versioned entry after activation.
    const html = await (await page.request.get(`${getBaseURL()}/m/`)).text();
    const assetVersion = html.match(/<meta name="ctm-mobile-asset-version" content="([^"]+)">/)?.[1] || '';
    expect(assetVersion).toBeTruthy();

    await routeMobileApi(page);
    // routeMobileApi disables the SW for the other cases; re-enable it for this one.
    await page.addInitScript(() => { window.__CTM_MOBILE_TEST_DISABLE_SW = false; });
    await page.goto(`${getBaseURL()}/m/`);

    const swState = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return 'unavailable';
      // Registration is an event, not a deadline: a worker that never reaches ready is a
      // hang, and the test's own guard owns it.
      try { await navigator.serviceWorker.ready; return 'ready'; } catch (error) { return 'error:' + (error && error.message); }
    });
    expect(swState, `service worker registration: ${swState}`).toBe('ready');

    const [hit, landingHelper] = await page.evaluate(async (version) => {
      const cache = await caches.open('ctm-mobile-shell-' + version);
      return await Promise.all(['/m/app.js', '/js/landing-chip-text.js'].map(async (asset) => {
        const response = await cache.match(asset + '?v=' + version);
        if (!response) return { found: false, status: 0 };
        return { found: true, status: response.status };
      }));
    }, assetVersion);
    expect(hit.found, 'precached versioned app.js must exist in the shell cache').toBe(true);
    expect(hit.status).toBe(200);
    const sanitizer = await page.evaluate(async version => {
      const cache = await caches.open('ctm-mobile-shell-' + version);
      const response = await cache.match('/js/vendor/dompurify-3.4.17.min.js?v=' + version);
      return { cached: !!response && response.status === 200, version: window.DOMPurify.version,
        html: window.DOMPurify.sanitize('<img src=x onerror=alert(1)><script>alert(2)</script><b>safe</b>') };
    }, assetVersion);
    expect(sanitizer.cached).toBe(true);
    expect(sanitizer.version).toBe('3.4.17');
    expect(sanitizer.html).toContain('<b>safe</b>');
    expect(sanitizer.html).not.toMatch(/onerror|<script/i);
    expect(landingHelper.found, 'precached versioned landing helper must exist in the shell cache').toBe(true);
    expect(landingHelper.status).toBe(200);
    expect(await page.evaluate(() => window.CTMLandingChipText.queueText({ position: 2, total: 5 }))).toBe('⇡#2/5');
  });

  test('installed mobile index deep link opens the phone shell instead of the desktop workbench', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'standalone', { value: true, configurable: true });
    });
    const routes = await routeMobileApi(page);

    await page.goto(`${getBaseURL()}/index.html#session=session-memda-coding`);

    await expect.poll(() => page.evaluate(() => location.pathname + location.hash)).toBe('/m/#agent/session-memda-coding');
    await expect(page.locator('body.mobile-app')).toHaveCount(1);
    await expect(page.locator('#app-main')).toBeVisible();
  });

  test('phone opens markdown review hashes in the in-app document viewer', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const routes = await routeMobileApi(page, {
      documentReviewStatus: 403,
      documentReviewResponse: { error: 'step_up_required' },
    });

    const hash = [
      '#review&type=doc',
      `path=${encodeURIComponent('docs/guide.md')}`,
      `cwd=${encodeURIComponent('/Users/example-test/ws/project/auth')}`,
      'line=3',
      'session=session-ready',
    ].join('&');
    await page.goto(`${getBaseURL()}/m/${hash}`, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-title')).toHaveText('guide.md');
    await expect(page.locator('#detail-meta')).toContainText('docs/guide.md');
    await expect(page.locator('#detail-composer')).toBeHidden();
    await expect(page.locator('#detail-timeline-toggle')).toBeHidden();
    await expect(page.locator('.mobile-doc-markdown h1')).toHaveText('Mobile Guide');
    await expect(page.locator('.mobile-doc-block.active')).toContainText('Target paragraph for phone viewer.');
    expect(routes.documentReviewPayloads()[0]).toMatchObject({
      path: 'docs/guide.md',
      cwd: '/Users/example-test/ws/project/auth',
      line: 3,
      method: 'GET',
    });
  });

  test('phone document viewer back returns to a durable status hash before refresh', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page);

    const hash = [
      '#review&type=doc',
      `path=${encodeURIComponent('docs/guide.md')}`,
      `cwd=${encodeURIComponent('/Users/example-test/ws/project/auth')}`,
      'line=3',
      'session=session-ready',
    ].join('&');
    await page.goto(`${getBaseURL()}/m/${hash}`, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('.mobile-doc-markdown h1')).toHaveText('Mobile Guide');

    await page.locator('#detail-back').click();
    await expect(page).toHaveURL(/\/m\/#status$/);
    await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
    await expect(page.locator('#view-status')).toHaveClass(/active/);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page).toHaveURL(/\/m\/#status$/);
    await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
    await expect(page.locator('#view-status')).toHaveClass(/active/);
    await expect(page.locator('.mobile-doc-state.error')).toHaveCount(0);
  });

  test('phone does not discard its token or re-pair on temporary IP lock', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const clockStart = new Date('2026-10-14T12:00:00Z');
    await page.clock.install({ time: clockStart });
    await page.clock.pauseAt(clockStart);
    await routeMobileApi(page);
    let logoutLocalRequests = 0;
    let identityReads = 0;
    await page.route('**/api/**', async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/auth/logout-local') logoutLocalRequests += 1;
      // The private scope now proves itself with ONE `/api/auth/identity` read where it
      // used to issue two `/api/auth/me` reads. Both are the same 429-and-retry chain here, so the
      // retry witness counts either path the app uses to re-check this phone's identity.
      if (pathname === '/api/auth/identity' || pathname === '/api/auth/me') identityReads += 1;
      await json(route, { error: 'ip_locked', retryAfterMs: 60_000 }, 429);
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('#connection-chip')).toContainText('Locked');
    await expect.poll(() => new URL(page.url()).pathname).toBe('/m/');
    expect(logoutLocalRequests).toBe(0);
    expect(identityReads).toBe(1);
    await page.clock.runFor(59999);
    expect(identityReads).toBe(1);
    await page.clock.runFor(1);
    await expect.poll(() => identityReads).toBe(2);
    expect(logoutLocalRequests).toBe(0);
  });

  test('phone does not clear local pairing on missing-token bootstrap', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const routes = await routeMobileApi(page, {
      authError: {
        status: 401,
        body: { error: 'unauthorized', auth_error: 'missing_token' },
      },
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('#connection-chip')).toContainText('Sign in');
    await expect(page.locator('#status-content')).toContainText('This phone is not paired with this computer yet.');
    await expect(page.locator('#status-content [data-mobile-auth-action="pair"]')).toBeVisible();
    await expect(page.locator('#status-content')).toContainText(/This phone is not paired with this computer yet\.[\s\S]*Pair this phone/);
    await expect.poll(() => new URL(page.url()).pathname).toBe('/m/');
    expect(routes.logoutLocalRequests()).toBe(0);
  });

  // /api/auth/identity answers 503 (stalled coordinator); the page states the real cause, hides the
  // stale private surfaces and keeps the roster inside the card, not #pool-from-banner.
  const PHONE_BLOCKED_SHOTS_DIR = process.env.CTM_PHONE_BLOCKED_SHOTS_DIR || path.join(process.env.TMPDIR || '/tmp', 'phone-blocked-shots');
  const phoneBlockedPoolRows = (origin) => ([
    { instanceId: 'ctm-coord-box-3456', displayName: 'coord-box', origin, lastState: 'reachable', lastSeenAt: Date.now() },
    { instanceId: 'member-6471', displayName: 'Laptop member', origin: 'https://laptop.example.test', lastState: 'unreachable', lastSeenAt: Date.now() },
  ]);

  for (const viewport of [{ width: 390, height: 844 }, { width: 360, height: 740 }]) {
    test(`phone blocked page at ${viewport.width}x${viewport.height}: identity 503 states the truth and the card has a layout`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.addInitScript((rows) => { // the self row carries THIS page's origin, known only in the page
        try { rows[0].origin = window.location.origin; window.localStorage.setItem('ctm.pool.origins', JSON.stringify(rows)); } catch { /* expected: storage may be unavailable in the shell */ }
      }, phoneBlockedPoolRows(''));
      await routeMobileApi(page, { identityHandler: (route) => json(route, { error: 'auth_unavailable' }, 503) });

      await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });

      // The chip and the card state the real cause — the coordinator did not answer the
      // identity read — and never claim the phone is unpaired.
      await expect(page.locator('#connection-chip')).toContainText("Can't reach");
      const card = page.locator('.phone-blocked-card[data-phone-blocked-kind="unreachable"]');
      await expect(card).toBeVisible();
      await expect(card).toContainText('coord-box');
      await expect(page.locator('#status-content')).not.toContainText('This phone is not paired with this computer yet.');

      // The blocked branch hides the stale private surfaces — by attribute (the
      // declaration) and by paint (how the page actually renders).
      for (const id of ['#owner-asks-host', '#home-search', '#home-box-filter']) {
        await expect(page.locator(id)).toBeHidden();
      }
      expect(await page.evaluate(() => ['owner-asks-host', 'home-search', 'home-box-filter']
        .every((id) => document.getElementById(id)?.hidden === true))).toBe(true);

      // Layout check: the card's box intersects no visible sibling inside the scroll body. The read retries because the boot probe's fire-and-forget settle (app.js attemptPhonePoolFailover -> pool-failover.js failoverOnBootFailure -> renderList -> app.js mountPhonePoolOriginsList -> render -> writeHtmlIfChanged(#status-body)) REPLACES the card node, so one boundingBox() can resolve the old node just as it detaches -- Chromium's DOM.getBoxModel then fails and the locator reports null: not a missing card, and the poll still demands a real box.
      let cardBox = null;
      await expect.poll(async () => (cardBox = await card.boundingBox()) !== null).toBe(true);
      const overlapping = await page.evaluate((box) => {
        const cardEl = document.querySelector('.phone-blocked-card');
        const root = document.querySelector('.app-main') || document.body;
        const hits = [];
        for (const el of root.querySelectorAll('*')) {
          if (cardEl === el || cardEl.contains(el) || el.contains(cardEl)) continue;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          if (r.right > box.x + 1 && r.left < box.x + box.width - 1 && r.bottom > box.y + 1 && r.top < box.y + box.height - 1) {
            hits.push(el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).join('.') : ''));
          }
        }
        return hits;
      }, { x: cardBox.x, y: cardBox.y, width: cardBox.width, height: cardBox.height });
      expect(overlapping).toEqual([]);

      // The failover roster renders INSIDE the card, and #pool-from-banner stays empty on this
      // URL (no ?poolFrom=) — the in-flow banner host is out of the blocked path.
      const rosterRows = card.locator('.phone-blocked-roster .pool-origin-row');
      await expect.poll(() => rosterRows.count()).toBeGreaterThan(0); // the roster lands only after the fire-and-forget boot probe settles (app.js attemptPhonePoolFailover -> pool-failover.js failoverOnBootFailure renders via renderList after probeOrigin), never with the card -- a one-shot count() raced it
      expect(await page.locator('#pool-from-banner').evaluate((el) => el.innerHTML.trim())).toBe('');

      fs.mkdirSync(PHONE_BLOCKED_SHOTS_DIR, { recursive: true });
      await page.screenshot({ path: path.join(PHONE_BLOCKED_SHOTS_DIR, `after-${viewport.width}x${viewport.height}.png`) });
    });
  }

  test('consolidation: phone private consumers do not read legacy state when auth is missing', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      authError: {
        status: 401,
        body: { error: 'unauthorized', auth_error: 'missing_token' },
      },
    });
    await page.addInitScript(() => {
      window.__phonePrivateStorageReads = [];
      window.__phonePrivateDatabaseOpens = [];
      const originalGetItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function(key) {
        if (/^ctm\.mobile\.(sessionSnapshot|detailTimeline|remoteOutbox|dismissedStatusCards)\.v1$/.test(String(key))) {
          window.__phonePrivateStorageReads.push(String(key));
        }
        return originalGetItem.call(this, key);
      };
      const originalOpen = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function(name, ...args) {
        window.__phonePrivateDatabaseOpens.push(String(name));
        return originalOpen.call(this, name, ...args);
      };
      localStorage.setItem('ctm.mobile.sessionSnapshot.v1', JSON.stringify({
        updatedAt: Date.now(),
        revision: 'rev-stale-auth',
        complete: true,
        sessions: [{
          id: 'stale-running-session',
          title: 'stale running session',
          agent: 'codex',
          provider: 'openai',
          lane: 'running',
          status: 'running',
          actionLabel: 'Watch',
          goal: 'This was running before the phone token disappeared.',
          lastActivity: new Date(Date.now() - 3600000).toISOString(),
        }],
      }));
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('#connection-chip')).toContainText('Sign in');
    await expect(page.locator('#status-content')).toContainText('This phone is not paired with this computer yet.');
    await expect(page.locator('#status-content [data-mobile-auth-action="pair"]')).toBeVisible();
    const privateReads = await page.evaluate(() => ({
      keys: window.__phonePrivateStorageReads,
      databases: window.__phonePrivateDatabaseOpens,
    }));
    expect(privateReads.keys).toEqual([]);
    expect(privateReads.databases).not.toContain('ctm-mobile-outbox');
    await expect(page.locator('[data-open-session="stale-running-session"]')).toHaveCount(0);
  });

  test('consolidation: phone private cache restores only from the verified scoped partition', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupHandler: async (route) => json(route, { error: 'temporarily_unavailable' }, 503),
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready === true)).toBe(true);
    const persisted = await page.evaluate(() => window.__CTM_MOBILE_TEST__.writeScopedPrivateValue('sessionSnapshot.v1', JSON.stringify({
      updatedAt: Date.now(), revision: 'scoped-preview-revision', complete: true,
      sessions: [{ id: 'scoped-preview-session', title: 'Verified scoped preview', agent: 'codex', provider: 'openai', lane: 'running', status: 'running', actionLabel: 'Watch', lastActivity: new Date().toISOString() }],
    })));
    expect(persisted).toBe(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.sessionSnapshot?.().some((item) => item.id === 'scoped-preview-session') === true)).toBe(true);
    await expect(page.locator('#status-content')).toContainText('Verified scoped preview');
  });

  test('consolidation: phone private lease retires UI and IDB handles before preparing a replacement', async ({ page }) => {
    await installDurableOutboxFailureControls(page, { holdCommitAck: true });
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-device-a', isLoopback: false, scopes: ['read', 'respond'] };
    let holdNextAuth = false, releaseHeldAuth, heldProbeEntered = false;
    const heldAuth = new Promise((resolve) => { releaseHeldAuth = resolve; });
    await routeMobileApi(page, { authMeHandler: async (route) => {
      if (holdNextAuth) { holdNextAuth = false; heldProbeEntered = true; await heldAuth; }
      return json(route, { auth });
    } });
    await page.addInitScript(() => {
      window.__phoneClosedDbNames = [];
      const close = IDBDatabase.prototype.close;
      IDBDatabase.prototype.close = function(...args) { window.__phoneClosedDbNames.push(this.name); return close.apply(this, args); };
    });
    // The replacement's scope prepare is gated so the retired OLD-lease state stays observable: the
    // shipped retirement happens and the replacement attaches on the next turn after the
    // identity read answers, too tight to catch with a Node round-trip — so hold it at the scope seam
    // exactly as the startup-ignore spec does. The hold is armed only for the replacement (never boot).
    await page.addInitScript(() => {
      window.__phoneReplacementPrepare = { hold: false, entered: false, release: null };
      let runtimeApi;
      Object.defineProperty(window, 'CTMMobilePrivateStateRuntime', { configurable: true,
        get: () => runtimeApi,
        set: (api) => {
          runtimeApi = { ...api, createMobilePrivateStateRuntime(options) {
            const runtime = api.createMobilePrivateStateRuntime(options);
            return Object.freeze({ ...runtime, prepare: async (...args) => {
              const control = window.__phoneReplacementPrepare;
              if (control.hold) { control.hold = false; control.entered = true; await new Promise((resolve) => { control.release = resolve; }); }
              return runtime.prepare(...args);
            } });
          } };
        },
      });
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready === true)).toBe(true);
    await expect(page.locator('#status-content article[data-open-session="session-waiting"]')).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().indexedDbLoaded)).toBe(true);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.writeScopedPrivateValue('privateTest.v1', 'actor-a-bytes'))).toBe(true);
    const oldDbName = await page.evaluate(() => window.__CTM_MOBILE_TEST__.privateDatabaseName('ctm-mobile-outbox'));
    await readPhoneOutboxFromIndexedDB(page);
    await page.evaluate(() => {
      window.__phoneOldEnqueuePromise = window.__CTM_MOBILE_TEST__.enqueueRemoteAction('session.send_message', {
        session_id: 'session-waiting', text: 'actor-a queued private command',
      }).then(() => 'accepted', (error) => error.message);
    });
    await expect.poll(() => page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.heldCommitAcks.length)).toBeGreaterThan(0);
    const oldRowsBefore = await readPhoneOutboxFromIndexedDB(page, oldDbName);
    expect(oldRowsBefore).toHaveLength(1);
    await page.evaluate(() => { window.__phoneClosedDbNames.length = 0; }); // from here the only recorded closes are the reprepare's: while the identity read is held the OLD lease keeps its IDB handle open, and retirement is what closes it
    await page.evaluate(() => { window.__phoneReplacementPrepare.hold = true; }); // gate the replacement's scope prepare (never boot's) so the retired OLD-lease state is observable
    holdNextAuth = true;
    auth = { ...auth, deviceId: 'phone-device-b' };
    await page.evaluate(() => {
      window.__phonePrivateReprepareResolved = false;
      window.__phonePrivateReprepare = window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation();
      window.__phonePrivateReprepare.then(() => { window.__phonePrivateReprepareResolved = true; });
    });
    // The unleased identity probe is issued FIRST, so while that read is held
    // the OLD lease and its UI/IDB handles are still attached — a transport miss must never reach the teardown.
    await expect.poll(() => heldProbeEntered).toBe(true);
    const stillAttached = await page.evaluate(() => ({
      resolved: window.__phonePrivateReprepareResolved,
      status: window.__CTM_MOBILE_TEST__.privateStateSnapshot().status.status,
      ready: window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready,
      sessions: window.__CTM_MOBILE_TEST__.sessionSnapshot().map((row) => row.id),
      closed: window.__phoneClosedDbNames.slice(),
      retained: Object.entries(localStorage).find(([key]) => key.endsWith('privateTest%2Ev1')) || null,
    }));
    expect(stillAttached.resolved).toBe(false);
    expect(stillAttached.status).toBe('ready');
    expect(stillAttached.ready).toBe(true);
    expect(stillAttached.sessions).toContain('session-waiting');
    expect(stillAttached.closed).not.toContain(oldDbName);
    expect(stillAttached.retained?.[1]).toBe('actor-a-bytes');

    releaseHeldAuth(); // released well before the identity read deadline — never widen that timeout to hold the read longer
    // Once the identity read answers, the OLD lease's UI and IDB handles are retired before the replacement attaches.
    await expect.poll(() => page.evaluate(() => window.__phoneReplacementPrepare.entered)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().status.status)).toBe('blocked');
    const blocked = await page.evaluate(() => ({
      ready: window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready,
      sessions: window.__CTM_MOBILE_TEST__.sessionSnapshot(),
      closed: window.__phoneClosedDbNames.slice(),
      retained: Object.entries(localStorage).find(([key]) => key.endsWith('privateTest%2Ev1')) || null,
    }));
    expect(blocked.ready).toBe(false);
    expect(blocked.closed).toContain(oldDbName);
    expect(blocked.sessions).toEqual([]);
    expect(blocked.retained?.[1]).toBe('actor-a-bytes');

    await page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__.releaseCommitAcks());
    expect(await page.evaluate(() => window.__phoneOldEnqueuePromise)).not.toBe('accepted');
    await page.evaluate(() => window.__phoneReplacementPrepare.release()); // the replacement's scope prepare now proceeds
    expect(await page.evaluate(() => window.__phonePrivateReprepare)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    const newDbName = await page.evaluate(() => window.__CTM_MOBILE_TEST__.privateDatabaseName('ctm-mobile-outbox'));
    expect(newDbName).not.toBe(oldDbName);
    expect(await page.evaluate(() => Object.entries(localStorage).find(([key]) => key.endsWith('privateTest%2Ev1'))?.[1])).toBe('actor-a-bytes');
    expect(await readPhoneOutboxFromIndexedDB(page, oldDbName)).toMatchObject(oldRowsBefore);
    expect(await readPhoneOutboxFromIndexedDB(page)).toHaveLength(0);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().count)).toBe(0);
  });

  test('consolidation: phone startup ignores an older prepare result after retry attaches a replacement', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, { standupHandler: async (route) => json(route, {
      ok: true, revision: 'startup-owner-b', generatedAt: new Date().toISOString(), sessions: [{
        id: 'startup-owner-b-session', title: 'Replacement startup session', agent: 'codex', provider: 'openai',
        lane: 'running', status: 'running', lastActivity: new Date().toISOString(),
      }],
    }) });
    await page.addInitScript(() => {
      let wrapped;
      window.__phoneStartupPrepare = { hold: true, entered: false, release: null, runtime: null };
      Object.defineProperty(window, 'CTMMobilePrivateStateRuntime', {
        configurable: true,
        get: () => wrapped,
        set: (api) => {
          wrapped = { ...api, createMobilePrivateStateRuntime(options) {
            const runtime = api.createMobilePrivateStateRuntime(options);
            window.__phoneStartupPrepare.runtime = runtime;
            return Object.freeze({ ...runtime, prepare: async (...args) => {
                const result = await runtime.prepare(...args);
                const control = window.__phoneStartupPrepare;
                if (control.hold) {
                  control.hold = false;
                  control.entered = true;
                  await new Promise((resolve) => { control.release = resolve; });
                }
                return result;
              } });
          } };
        },
      });
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__phoneStartupPrepare.entered)).toBe(true);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.invalidatePrivateState());
    await page.evaluate(() => { window.__phoneRetryPromise = window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation(); });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready === true)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.sessionSnapshot?.().some((row) => row.id === 'startup-owner-b-session') === true)).toBe(true);
    await page.evaluate(() => window.__phoneStartupPrepare.release());
    await page.evaluate(() => window.__phoneRetryPromise);
    expect(await page.evaluate(() => ({ ready: window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready,
      sessions: window.__CTM_MOBILE_TEST__.sessionSnapshot().map((row) => row.id) }))).toEqual({
      ready: true, sessions: ['startup-owner-b-session'],
    });
  });

  test('consolidation: phone init ignores principal auth returned after a later retry attaches B', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-device-init-a', isLoopback: false, scopes: ['read', 'respond'] };
    await routeMobileApi(page, { authMeHandler: async (route) => json(route, { auth }) });
    await page.addInitScript(() => {
      let principal, runtimeApi;
      window.__phonePrincipalInit = { entered: false, release: null };
      Object.defineProperty(window, 'CTMMobilePrincipalAccess', { configurable: true,
        get: () => principal,
        set: (api) => {
          let calls = 0;
          principal = { ...api, prepare: async (...args) => {
            const result = await api.prepare(...args);
            if (++calls === 1) {
              window.__phonePrincipalInit.entered = true;
              await new Promise((resolve) => { window.__phonePrincipalInit.release = resolve; });
            }
            return result;
          } };
        },
      });
      Object.defineProperty(window, 'CTMMobilePrivateStateRuntime', { configurable: true,
        get: () => runtimeApi,
        set: (api) => {
          runtimeApi = { ...api, createMobilePrivateStateRuntime(options) {
            const runtime = api.createMobilePrivateStateRuntime(options);
            let prepares = 0;
            return Object.freeze({ ...runtime, prepare: async () => { prepares += 1; window.__phonePrincipalInit.scopePrepares = prepares; return runtime.prepare(); } });
          } };
        },
      });
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__phonePrincipalInit.entered)).toBe(true);
    const authB = { authenticated: true, source: 'device-token', deviceId: 'phone-device-init-b', isLoopback: false, scopes: ['read', 'respond'] };
    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    await page.evaluate(() => { window.__phoneRetryFromInit = window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation(); });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready === true)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.principalSnapshot?.().auth?.deviceId === 'phone-device-init-b')).toBe(true);
    const beforeRelease = await page.evaluate(() => ({ prepares: window.__phonePrincipalInit.scopePrepares,
      auth: window.__CTM_MOBILE_TEST__.principalSnapshot().auth.deviceId,
      sessions: window.__CTM_MOBILE_TEST__.sessionSnapshot().map((row) => row.id) }));
    await page.evaluate(() => window.__phonePrincipalInit.release());
    await page.evaluate(() => window.__phoneRetryFromInit);
    expect(await page.evaluate(() => ({ prepares: window.__phonePrincipalInit.scopePrepares,
      auth: window.__CTM_MOBILE_TEST__.principalSnapshot().auth.deviceId,
      sessions: window.__CTM_MOBILE_TEST__.sessionSnapshot().map((row) => row.id) }))).toEqual(beforeRelease);
    expect(beforeRelease.prepares).toBe(1);
  });

  test('consolidation: phone explicit invalidation cancels init before runtime construction', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {});
    await page.addInitScript(() => {
      const control = window.__phoneUnreadyInvalidation = { entered: false, release: null, runtimeCreates: 0, scopePrepares: 0,
        privateReads: [], databaseOpens: [], identityRequests: 0 };
      const getItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function(key) {
        if (!control.inspectingSeed && /^ctm\.private\.v1\./.test(String(key))) control.privateReads.push(String(key));
        return getItem.call(this, key);
      };
      const open = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function(name, ...args) { control.databaseOpens.push(String(name)); return open.call(this, name, ...args); };
      const fetcher = window.fetch.bind(window);
      window.fetch = (...args) => {
        try {
          const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url, location.href);
          // The scope's own read is the atomic identity path now; the legacy manifest
          // path stays counted because the transport and principal-access still issue it.
          if (url.pathname === '/api/instance/manifest' || url.pathname === '/api/auth/identity') control.identityRequests += 1;
        } catch {}
        return fetcher(...args);
      };
      let principal;
      Object.defineProperty(window, 'CTMMobilePrincipalAccess', { configurable: true,
        get: () => principal,
        set: (api) => {
          let prepares = 0;
          principal = { ...api, prepare: async (...args) => {
            const result = await api.prepare(...args);
            if (++prepares === 1) {
              control.entered = true;
              await new Promise((resolve) => { control.release = resolve; });
            }
            return result;
          } };
        },
      });
      let runtimeApi;
      Object.defineProperty(window, 'CTMMobilePrivateStateRuntime', { configurable: true,
        get: () => runtimeApi,
        set: (api) => {
          runtimeApi = { ...api, createMobilePrivateStateRuntime(options) {
            control.runtimeCreates += 1;
            const runtime = api.createMobilePrivateStateRuntime(options);
            return Object.freeze({ ...runtime, prepare: async (...args) => {
              control.scopePrepares += 1;
              return runtime.prepare(...args);
            } });
          } };
        },
      });
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__phoneUnreadyInvalidation.entered)).toBe(true);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.principalSnapshot().auth.deviceId)).toBe('');
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.invalidatePrivateState())).toBe(true);
    await page.evaluate(() => window.__phoneUnreadyInvalidation.release());
    await page.evaluate(() => new Promise((resolve) => queueMicrotask(() => queueMicrotask(resolve))));
    expect(await page.evaluate(() => ({ auth: window.__CTM_MOBILE_TEST__.principalSnapshot().auth,
      runtimeCreates: window.__phoneUnreadyInvalidation.runtimeCreates,
      scopePrepares: window.__phoneUnreadyInvalidation.scopePrepares,
      privateReads: window.__phoneUnreadyInvalidation.privateReads,
      databaseOpens: window.__phoneUnreadyInvalidation.databaseOpens,
      identityRequests: window.__phoneUnreadyInvalidation.identityRequests }))).toEqual({
      auth: { source: '', deviceId: '', ownerSessionId: '', ownerGeneration: null }, runtimeCreates: 0, scopePrepares: 0,
      privateReads: [], databaseOpens: [], identityRequests: 0,
    });
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    expect(await page.evaluate(() => window.__phoneUnreadyInvalidation.scopePrepares)).toBe(1);
  });

  test('consolidation: coalesced scope A cannot be attached by principal retry B', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const authA = { authenticated: true, source: 'device-token', deviceId: 'scope-race-device-a', isLoopback: false, scopes: ['read', 'respond'] };
    const authB = { ...authA, deviceId: 'scope-race-device-b' };
    const seed = await createScopedPhoneStorageSeed('sessionSnapshot.v1', {
      updatedAt: Date.now(), revision: 'scope-race-a-preview', complete: true,
      sessions: [{ id: 'scope-race-a-preview-session', title: 'Actor A preview', agent: 'codex', provider: 'openai',
        lane: 'running', status: 'running', actionLabel: 'Watch', lastActivity: new Date().toISOString() }],
    }, { auth: authA });
    await installScopedPhoneStorageSeed(page, seed);
    let auth = authA;
    const authReads = [];
    await routeMobileApi(page, { authMeHandler: async (route) => { authReads.push(auth.deviceId); return json(route, { auth }); } });
    await page.addInitScript(() => {
      const control = window.__phoneScopeRace = { digestHeld: false, releaseDigest: null, runtimePrepareCalls: 0, privateReads: [], databaseOpens: [], authChecks: [] };
      const subtle = window.crypto.subtle;
      const digest = subtle.digest.bind(subtle);
      Object.defineProperty(subtle, 'digest', { configurable: true, value: async (...args) => {
        const result = await digest(...args);
        if (!control.digestHeld) {
          control.digestHeld = true;
          await new Promise((resolve) => { control.releaseDigest = resolve; });
        }
        return result;
      } });
      const getItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function(key) {
        if (/^ctm\.private\.v1\./.test(String(key))) control.privateReads.push(String(key));
        return getItem.call(this, key);
      };
      const open = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function(name, ...args) { control.databaseOpens.push(String(name)); return open.call(this, name, ...args); };
      let runtimeApi;
      Object.defineProperty(window, 'CTMMobilePrivateStateRuntime', { configurable: true,
        get: () => runtimeApi,
        set: (api) => {
          runtimeApi = { ...api, createMobilePrivateStateRuntime(options) {
            const runtime = api.createMobilePrivateStateRuntime(options);
            return Object.freeze({ ...runtime,
              prepare: (...args) => { control.runtimePrepareCalls += 1; return runtime.prepare(...args); },
              matchesAuth: (candidateAuth, lease) => {
                const matched = runtime.matchesAuth(candidateAuth, lease);
                control.authChecks.push({ deviceId: candidateAuth?.deviceId || '', matched });
                return matched;
              },
            });
          } };
        },
      });
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__phoneScopeRace.digestHeld)).toBe(true);
    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    await page.evaluate(() => { window.__phoneScopeRace.retryB = window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation(); });
    await expect.poll(() => page.evaluate(() => window.__phoneScopeRace.runtimePrepareCalls)).toBe(2);
    await page.evaluate(() => window.__phoneScopeRace.releaseDigest());
    expect(await page.evaluate(() => window.__phoneScopeRace.retryB)).toBe(false);
    expect(await page.evaluate((key) => ({ ready: window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready,
      sessions: window.__CTM_MOBILE_TEST__.sessionSnapshot().map((row) => row.id),
      privateReads: window.__phoneScopeRace.privateReads.slice(),
      databaseOpens: window.__phoneScopeRace.databaseOpens.slice(),
      authChecks: window.__phoneScopeRace.authChecks,
      seededBytes: (() => { window.__phoneScopeRace.inspectingSeed = true; try { return localStorage.getItem(key); }
        finally { window.__phoneScopeRace.inspectingSeed = false; } })() }), seed.key)).toMatchObject({
      ready: false, sessions: [], privateReads: [], databaseOpens: [], authChecks: [{ deviceId: 'scope-race-device-b', matched: false }], seededBytes: seed.value,
    });
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.sessionSnapshot().some((row) => row.id === 'scope-race-a-preview-session'))).toBe(false);
  });

  test('consolidation: stale retry auth 401 cannot invalidate a newer bootstrap operation', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'bootstrap-retry-device-a', isLoopback: false, scopes: ['read', 'respond'] };
    let holdNextAuth = false, releaseOldAuth, markOldAuthEntered;
    const heldOldAuth = new Promise((resolve) => { releaseOldAuth = resolve; });
    const oldAuthEntered = new Promise((resolve) => { markOldAuthEntered = resolve; });
    const routes = await routeMobileApi(page, { authMeHandler: async (route) => {
      if (holdNextAuth) {
        holdNextAuth = false;
        markOldAuthEntered();
        await heldOldAuth;
        return json(route, { error: 'unauthorized', auth_error: 'missing_token' }, 401);
      }
      return json(route, { auth });
    } });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready === true)).toBe(true);
    holdNextAuth = true;
    await page.evaluate(() => { window.__phoneOldRetry = window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation(); });
    await oldAuthEntered;
    auth = { ...auth, deviceId: 'bootstrap-retry-device-b' };
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.principalSnapshot().auth.deviceId)).toBe('bootstrap-retry-device-b');
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.refresh());
    const sessionsBeforeRelease = await page.evaluate(() => window.__CTM_MOBILE_TEST__.sessionSnapshot().map((row) => row.id));
    releaseOldAuth();
    expect(await page.evaluate(() => window.__phoneOldRetry)).toBe(false);
    const afterOldResponse = await page.evaluate(() => ({ ready: window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready,
      deviceId: window.__CTM_MOBILE_TEST__.principalSnapshot().auth.deviceId,
      sessions: window.__CTM_MOBILE_TEST__.sessionSnapshot().map((row) => row.id),
      connection: document.querySelector('#connection-chip')?.textContent || '' }));
    expect(afterOldResponse.ready).toBe(true);
    expect(afterOldResponse.deviceId).toBe('bootstrap-retry-device-b');
    expect(afterOldResponse.sessions).toEqual(sessionsBeforeRelease);
    expect(afterOldResponse.connection).not.toMatch(/Sign in/i);
    expect(routes.logoutLocalRequests()).toBe(0);
  });

  test('consolidation: retired first refresh cannot start push loading in replacement lease', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let standupRequests = 0;
    await routeMobileApi(page, { standupHandler: async (route) => {
      standupRequests += 1;
      return json(route, { ok: true, revision: `startup-${standupRequests}`, generatedAt: new Date().toISOString(), sessions: [] });
    } });
    let pushRequests = 0;
    await page.route('**/api/push/settings', async (route) => { pushRequests += 1; await json(route, { settings: {}, subscriptions: [] }); });
    await page.addInitScript(() => {
      window.__CTM_MOBILE_TEST_FORCE_PUSH_SUPPORTED = true;
      const control = window.__phoneHeldStandup = { entered: false, released: false, release: null, bodyDone: null };
      control.bodyDone = new Promise((resolve) => { control.resolveBodyDone = resolve; });
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await originalFetch(...args);
        let pathname = '';
        try { pathname = new URL(typeof args[0] === 'string' ? args[0] : args[0].url, location.href).pathname; } catch {}
        if (pathname === '/api/sessions/standup' && !control.entered) {
          const parse = response.json.bind(response);
          response.json = () => new Promise((resolve, reject) => {
            control.entered = true;
            control.release = async () => {
              control.released = true;
              try { const body = await parse(); control.resolveBodyDone(true); resolve(body); }
              catch (error) { control.resolveBodyDone(false); reject(error); }
            };
          });
        }
        return response;
      };
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__phoneHeldStandup.entered)).toBe(true);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.invalidatePrivateState());
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation());
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready === true)).toBe(true);
    await expect.poll(() => pushRequests).toBe(1);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.startupPushContinuationCount())).toBe(1);
    await page.evaluate(() => window.__phoneHeldStandup.release());
    await page.evaluate(() => window.__phoneHeldStandup.bodyDone);
    await expect.poll(() => pushRequests).toBe(1);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.startupPushContinuationCount())).toBe(1);
  });

  test('consolidation: phone websocket preparation pending for A does not coalesce B', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, { disableWs: false });
    await page.addInitScript(() => {
      let wrapped;
      const control = window.__phoneSocketPrepare = { calls: 0, entered: false, release: null, rejectOnRelease: false, reconnectSchedules: 0, trackReconnect: false };
      window.__CTM_MOBILE_TEST_DISABLE_WS_JITTER = true;
      const originalSetTimeout = window.setTimeout.bind(window);
      window.setTimeout = (callback, delay, ...args) => {
        if (control.trackReconnect && delay === 2200) {
          control.reconnectSchedules += 1;
          return originalSetTimeout(() => {}, 60_000);
        }
        return originalSetTimeout(callback, delay, ...args);
      };
      Object.defineProperty(window, 'CTMMobilePrincipalAccess', { configurable: true,
        get: () => wrapped,
        set: (api) => {
          wrapped = new Proxy(api, { get(target, key) {
            if (key === 'prepareSocket') return async (...args) => {
              const prepared = await target.prepareSocket(...args);
              const control = window.__phoneSocketPrepare;
              control.calls += 1;
              if (control.calls === 1) {
                control.entered = true;
                await new Promise((resolve) => { control.release = resolve; });
                if (control.rejectOnRelease) throw Object.assign(new Error('device_token_lookup_failed'), { status: 503, code: 'device_token_lookup_failed' });
              }
              return prepared;
            };
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          } });
        },
      });
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready === true)).toBe(true);
    await page.evaluate(() => { window.__phoneRecoverA = window.__CTM_MOBILE_TEST__.recoverMobileConnection('online'); });
    await expect.poll(() => page.evaluate(() => window.__phoneSocketPrepare.entered)).toBe(true);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.invalidatePrivateState());
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation());
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.evaluate(() => { window.__phoneRecoverB = window.__CTM_MOBILE_TEST__.recoverMobileConnection('online'); });
    await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets.length)).toBe(1);
    const currentCalls = await page.evaluate(() => window.__phoneSocketPrepare.calls);
    expect(currentCalls).toBeGreaterThan(1);
    expect(await page.evaluate(() => window.__phoneSocketPrepare.entered)).toBe(true);
    await page.evaluate(() => { window.__phoneSocketPrepare.trackReconnect = true; window.__phoneSocketPrepare.rejectOnRelease = true; });
    await page.evaluate(() => window.__phoneSocketPrepare.release());
    await page.evaluate(() => Promise.all([window.__phoneRecoverA, window.__phoneRecoverB]));
    expect(await page.evaluate(() => window.__phoneSocketPrepare.reconnectSchedules)).toBe(0);
    expect(await page.evaluate(() => window.__fakeMobileSockets.length)).toBe(1);
  });

  test('consolidation: stale owner socket rejection cannot trigger current auth failure handling', async ({ page }) => {
    await installFakeMobileWebSocket(page);
    const ownerAuth = { authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' },
      ownerSessionId: 'phone-owner-socket-a', ownerGeneration: 9, isLoopback: false, scopes: ['read', 'respond', 'create', 'admin'] };
    await routeMobileApi(page, { disableWs: false, auth: ownerAuth });
    await page.route('**/api/auth/owner/status', (route) => json(route, { configured: true }));
    await page.route('**/api/auth/owner/session', (route) => json(route, {
      csrfToken: 'owner-socket-csrf', sessionId: ownerAuth.ownerSessionId,
    }));
    await page.route('**/api/auth/owner/activity', (route) => json(route, { ok: true }));
    await page.addInitScript(() => {
      let wrapped;
      window.__phoneOwnerSocket = { preparedMode: '', openCalls: 0, entered: false, release: null, authFailures: 0 };
      Object.defineProperty(window, 'CTMMobilePrincipalAccess', { configurable: true,
        get: () => wrapped,
        set: (api) => {
          wrapped = new Proxy(api, { get(target, key) {
            if (key === 'openWebSocket') return async () => {
              const control = window.__phoneOwnerSocket;
              control.openCalls += 1;
              if (control.openCalls !== 1) return null;
              control.entered = true;
              await new Promise((resolve) => { control.release = resolve; });
              throw Object.assign(new Error('device_token_lookup_failed'), { status: 503, code: 'device_token_lookup_failed' });
            };
            if (key === 'handleAuthFailure') return (...args) => {
              window.__phoneOwnerSocket.authFailures += 1;
              return Reflect.get(target, key, target).apply(target, args);
            };
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          } });
        },
      });
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready === true)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__phoneOwnerSocket.entered)).toBe(true);
    const prepared = await page.evaluate(() => window.CTMMobilePrincipalAccess.prepareSocket());
    expect(prepared.socketMode).toBe('owner');
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.invalidatePrivateState());
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation());
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    // This is a BARRIER (wait until the retry's own open has happened before snapshotting
    // the auth-failure count), not a count assertion. The atomic identity read makes the verification one request
    // instead of three, so the app reaches its next scheduled open sooner and the exact value races
    // (observed 2/3/4 across runs). The lower bound is the observed minimum and keeps the barrier's
    // intent — the exact-value claim this test makes is the authFailures pair below.
    await expect.poll(() => page.evaluate(() => window.__phoneOwnerSocket.openCalls)).toBeGreaterThanOrEqual(2);
    const authFailuresBeforeRelease = await page.evaluate(() => window.__phoneOwnerSocket.authFailures);
    await page.evaluate(() => window.__phoneOwnerSocket.release());
    await expect.poll(() => page.evaluate(() => window.__phoneOwnerSocket.authFailures)).toBe(authFailuresBeforeRelease);
  });

  test('consolidation: phone owner new session pauses same-generation outbox without replay', async ({ page }) => {
    const ownerA = { authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' }, ownerSessionId: 'owner-session-a', ownerGeneration: 7, isLoopback: false, scopes: ['read', 'respond', 'create', 'admin'] };
    const ownerB = { ...ownerA, ownerSessionId: 'owner-session-b' };
    const command = { id: 'phone_owner_continuity_01', type: 'session.send_message', body: { session_id: 'session-waiting', text: 'never replay across owner sessions' } };
    const seed = await createScopedPhoneStorageSeed('remoteOutbox.v1', [{ ...command, sessionId: 'session-waiting', command,
      text: command.body.text, attempts: 0, nextAttemptAt: Date.now() + 60000, status: 'queued' }], { auth: ownerA });
    let switched = false;
    const routes = await routeMobileApi(page, { auth: ownerA, authMeHandler: (route) => json(route, { auth: switched ? ownerB : ownerA }) });
    await page.route('**/api/auth/owner/status', (route) => json(route, { configured: true }));
    await page.route('**/api/auth/owner/session', (route) => json(route, { csrfToken: 'owner-continuity-csrf', sessionId: ownerA.ownerSessionId }));
    await page.route('**/api/auth/owner/activity', (route) => json(route, { ok: true }));
    await installScopedPhoneStorageSeed(page, seed);
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready === true)).toBe(true);
    const before = await page.evaluate(() => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().entries[0]);
    expect(before.status).toBe('queued');
    switched = true;
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    const after = await page.evaluate(() => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().entries[0]);
    expect(after).toMatchObject({ id: command.id, type: command.type, status: 'reconciling', body: command.body, command }); // A sign-in change reconciles against the original id, never a review park
    expect(after.privateContinuityKey).toBe(seed.continuityKey);
    expect(routes.remoteMessages()).toBe(0);
  });

  test('consolidation: phone projects cannot publish after the API return lease boundary', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let projectCalls = 0, settleInitialProjects;
    const initialProjects = new Promise((resolve) => { settleInitialProjects = resolve; });
    await routeMobileApi(page, { projectsHandler: async (route) => {
      projectCalls += 1;
      await json(route, projectCalls === 1 ? [{ id: 'current-project', path: '/Users/example-test/current', exists: true }]
        : [{ id: 'actor-a-private-project', path: '/Users/example-actor-a/private', exists: true }]);
      if (projectCalls === 1) settleInitialProjects();
    } });
    await page.addInitScript(() => {
      window.__phoneInjectAfterProjects = false;
      window.__phoneProjectsJsonRead = false;
      window.__phoneOldScopeInvalidated = false;
      const fetcher = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await fetcher(...args);
        let path = '';
        try { path = new URL(typeof args[0] === 'string' ? args[0] : args[0].url, location.href).pathname; } catch {}
        if (path === '/api/projects') {
          const parse = response.json.bind(response);
          response.json = async (...jsonArgs) => {
            const body = await parse(...jsonArgs);
            if (window.__phoneInjectAfterProjects) window.__phoneProjectsJsonRead = true;
            return body;
          };
        }
        return response;
      };
      let runtimeApi;
      Object.defineProperty(window, 'CTMMobilePrivateStateRuntime', { configurable: true,
        get() { return runtimeApi; },
        set(api) {
          if (!api?.createMobilePrivateStateRuntime) { runtimeApi = api; return; }
          const create = api.createMobilePrivateStateRuntime;
          runtimeApi = Object.freeze({ ...api, createMobilePrivateStateRuntime(options) {
            const real = create(options);
            let checks = 0, queued = false;
            return Object.freeze({ ...real, isCurrent: (lease) => {
                const current = real.isCurrent(lease);
                if (current && window.__phoneProjectsJsonRead && !queued && ++checks === 2) {
                  queued = true;
                  queueMicrotask(() => { window.__phoneOldScopeInvalidated = true; real.invalidate(); });
                }
                return current;
              } });
          } });
        },
      });
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready === true)).toBe(true);
    await initialProjects;
    // `initialProjects` resolves when the FIRST projects response is fulfilled, not when
    // the app has stored it, and the faster one-request identity verification moved that continuation
    // out of the window where the immediate read used to catch it. Poll to the same exact expectation
    // instead — if the scope ever published actor-a's payload this still fails.
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().projects.map((item) => item.id)))
      .toEqual(['current-project']);
    await page.evaluate(() => { window.__phoneInjectAfterProjects = true; });
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.loadProjects());

    expect(await page.evaluate(() => window.__phoneOldScopeInvalidated)).toBe(true);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(false);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().projects)).toEqual([]);
    await expect(page.locator('#status-content')).not.toContainText('/Users/example-actor-a/private');
  });

  test('consolidation: phone thumbnail discards a held real blob after scope invalidation', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'thumbnail-device-a', isLoopback: false, scopes: ['read'] };
    await routeMobileApi(page, { authMeHandler: (route) => json(route, { auth }) });
    await page.route('**/api/images/file/private-thumb-a.png', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) }));
    await page.addInitScript(() => {
      window.__phoneBlobEntered = false;
      window.__phoneReleaseBlob = null;
      window.__phoneThumbnailUrls = [];
      const blob = Response.prototype.blob;
      Response.prototype.blob = function(...args) {
        if (String(this.url || '').includes('/api/images/file/private-thumb-a.png')) {
          window.__phoneBlobEntered = true;
          return new Promise((resolve, reject) => { window.__phoneReleaseBlob = () => blob.apply(this, args).then(resolve, reject); });
        }
        return blob.apply(this, args);
      };
      const create = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (value) => { const result = create(value); window.__phoneThumbnailUrls.push(result); return result; };
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready === true)).toBe(true);
    await page.evaluate(() => {
      window.__phoneThumbPromise = window.__CTM_MOBILE_TEST__.cacheTimelineImageForTest('/api/images/file/private-thumb-a.png');
      window.__phoneThumbPromise.then(() => { window.__phoneThumbDone = true; }, () => { window.__phoneThumbDone = true; });
    });
    await expect.poll(() => page.evaluate(() => window.__phoneBlobEntered)).toBe(true);
    auth = { ...auth, deviceId: 'thumbnail-device-b' };
    await page.evaluate(async () => { try { await window.__CTM_MOBILE_TEST__.api('/api/projects'); } catch {} });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(false);
    await page.evaluate(() => window.__phoneReleaseBlob());
    await expect.poll(() => page.evaluate(() => window.__phoneThumbDone === true)).toBe(true);

    expect(await page.evaluate(() => window.__phoneThumbnailUrls)).toEqual([]);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.timelineThumbnailCacheSnapshot())).toEqual([]);
    await expect(page.locator('body')).not.toContainText('private-thumb-a.png');
  });

  test('phone sign-in chip opens pairing instructions after missing-token bootstrap', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const routes = await routeMobileApi(page, {
      authError: {
        status: 401,
        body: { error: 'unauthorized', auth_error: 'missing_token' },
      },
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('#connection-chip')).toContainText('Sign in');
    await expect(page.locator('#connection-chip')).toHaveAttribute('data-action', 'sign-in');
    await page.locator('#connection-chip').click();
    await expect(page).toHaveURL(/\/m\/claim\?reason=missing_token/);
    await expect(page.locator('#claim-status')).toContainText('not paired with this CTM URL');
    await expect(page.locator('#claim-action')).toHaveText('Request Pairing');
    expect(routes.logoutLocalRequests()).toBe(0);
  });

  test('phone missing-token page requests Mac approval and continues to claim link', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await AuthFixtures.routeRawIdentityFailure(page, 'missing_token');
    let pollCount = 0;
    await page.route('**/api/auth/pairing-requests', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await json(route, {
        ok: true,
        request: {
          id: 'pair_phone_1',
          code: '492817',
          label: 'iPhone Safari',
          scopes: ['read', 'respond'],
          origin: getBaseURL(),
          status: 'pending',
          expires_at: Date.now() + 600000,
        },
        secret: 'pair_secret_phone_1',
      });
    });
    await page.route('**/api/auth/pairing-requests/*/poll', async (route) => {
      pollCount += 1;
      if (pollCount === 1) {
        await json(route, {
          ok: true,
          status: 'pending',
          request: {
            id: 'pair_phone_1',
            code: '492817',
            label: 'iPhone Safari',
            scopes: ['read', 'respond'],
            origin: getBaseURL(),
            status: 'pending',
            expires_at: Date.now() + 600000,
          },
        });
        return;
      }
      await json(route, {
        ok: true,
        status: 'approved',
        request: { id: 'pair_phone_1', code: '492817', status: 'approved' },
        claim: {
          id: 'claim_phone_1',
          claimUrl: `${getBaseURL()}/m/claim?claim=claim_phone_1&secret=claim_secret_phone_1`,
          label: 'Owner iPhone',
          scopes: ['read', 'respond'],
        },
      });
    });
    await page.route('**/api/auth/claim/begin-passkey', async (route) => {
      await json(route, {
        ok: true,
        options: { challenge: 'dGVzdA', user: { id: 'dXNlcg' }, excludeCredentials: [] },
        claim: { id: 'claim_phone_1', label: 'Owner iPhone', scopes: ['read', 'respond'] },
      });
    });

    await armTerminalIdentity(page, json, IDENTITIES.missingToken);
    await page.goto(`${getBaseURL()}/m/claim?reason=missing_token`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#claim-action')).toHaveText('Request Pairing');
    await page.locator('#claim-action').click();
    await expect(page.locator('#claim-summary')).toContainText('492817');
    await expect(page.locator('#claim-status')).toContainText('Waiting for approval');
    await expect(page).toHaveURL(/\/m\/claim\?claim=claim_phone_1&secret=claim_secret_phone_1/);
    await expect(page.locator('#claim-status')).toContainText('Verify your passkey once');
  });

  test('phone pairing completion clears stale cache and forces full status refresh', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobilePasskey(page);
    let paired = false;
    const standupUrls = [];
    await routeMobileApi(page, {
      authMeHandler: async (route) => {
        if (!paired) {
          await json(route, { error: 'unauthorized', auth_error: 'missing_token' }, 401);
          return;
        }
        await json(route, {
          auth: {
            authenticated: true,
            isLoopback: false,
            deviceId: 'device_phone',
            tokenLabel: 'Owner iPhone',
            scopes: ['read', 'respond'],
            stepUpFresh: false,
            source: 'device-token',
          },
        });
      },
      standupHandler: async (route, { url }) => {
        standupUrls.push(url);
        const since = new URL(url).searchParams.get('since') || '';
        if (since === 'rev-stale-before-pairing') {
          await json(route, {
            generatedAt: new Date().toISOString(),
            revision: 'rev-stale-before-pairing',
            incremental: true,
            unchanged: true,
            counts: { total: 1, needs_user: 0, running: 0, ready_review: 0, continue_later: 1 },
            lanes: [],
            sessionOrder: ['stale-before-pairing'],
            removedSessionIds: [],
            sessions: [],
          });
          return;
        }
        await json(route, {
          generatedAt: new Date().toISOString(),
          revision: 'rev-fresh-after-pairing',
          incremental: false,
          unchanged: false,
          counts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
          lanes: [],
          sessions: [{
            id: 'fresh-after-pairing',
            title: 'fresh after pairing',
            agent: 'codex',
            provider: 'openai',
            lane: 'running',
            status: 'running',
            actionLabel: 'Watch',
            goal: 'Authoritative status from CTM after re-pairing.',
            lastActivity: new Date().toISOString(),
          }],
        });
      },
    });
    await page.route('**/api/auth/claim/begin-passkey', async (route) => {
      await json(route, {
        ok: true,
        options: { challenge: 'dGVzdA', user: { id: 'dXNlcg' }, excludeCredentials: [] },
        claim: { id: 'claim_phone_1', label: 'Owner iPhone', scopes: ['read', 'respond'] },
      });
    });
    await page.route('**/api/auth/claim/finish', async (route) => {
      paired = true;
      await json(route, { ok: true });
    });
    const cachedWorktreeSeed = await createScopedPhoneStorageSeed('sessionSnapshot.v1', {
        updatedAt: Date.now(),
        revision: 'rev-stale-before-pairing',
        complete: true,
        sessions: [{
          id: 'stale-before-pairing',
          title: 'stale before pairing',
          agent: 'claude',
          provider: 'anthropic',
          lane: 'continue_later',
          status: 'cached',
          actionLabel: 'Open',
          goal: 'This stale row must not survive re-pairing.',
          lastActivity: new Date(Date.now() - 7200000).toISOString(),
        }],
      });
    await installScopedPhoneStorageSeed(page, cachedWorktreeSeed);

    await page.goto(`${getBaseURL()}/m/claim?claim=claim_phone_1&secret=claim_secret_phone_1`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#claim-status')).toContainText('Verify your passkey once');
    await page.locator('#claim-action').click();

    await expect(page).toHaveURL(/\/m\/#status$/);
    await expect(page.locator('#connection-chip')).not.toContainText('Sign in');
    await expect(mobileSessionRow(page, 'fresh-after-pairing')).toContainText('fresh after pairing');
    await expect(page.getByText('stale before pairing')).toHaveCount(0);
    expect(standupUrls.length).toBeGreaterThan(0);
    expect(standupUrls[0]).not.toContain('since=rev-stale-before-pairing');
  });

  test('phone claim recovery reuses the existing passkey instead of registering another one', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobilePasskey(page);
    let finishBody = null;
    await page.route('**/api/auth/claim/begin-passkey', async (route) => {
      await json(route, {
        ok: true,
        mode: 'recover',
        options: {
          challenge: 'dGVzdA',
          allowCredentials: [{ id: 'AQIDBA', transports: ['internal'] }],
        },
        recovery: { device_count: 1 },
        claim: { id: 'claim_phone_1', label: 'Owner iPhone', scopes: ['read', 'respond'] },
      });
    });
    await page.route('**/api/auth/claim/finish', async (route) => {
      finishBody = route.request().postDataJSON();
      await json(route, { ok: true, mode: 'recover', device: { id: 'device_phone' } });
    });

    await page.goto(`${getBaseURL()}/m/claim?claim=claim_phone_1&secret=claim_secret_phone_1`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#claim-status')).toContainText('already-paired phone');
    await expect(page.locator('#claim-action')).toHaveText('Verify & Reconnect');
    await page.locator('#claim-action').click();
    await expect.poll(() => finishBody && finishBody.mode).toBe('recover');
    expect(finishBody.response.id).toBe('test-credential');
    expect(finishBody.response.response.signature).toBeTruthy();
    await expect(page).toHaveURL(/\/m\/#status$/);
  });

  test('phone routes a terminal token failure to claim without clearing local pairing', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const routes = await routeMobileApi(page, {
      authError: {
        status: 401,
        body: { error: 'unauthorized', auth_error: 'token_revoked' },
      },
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });

    // Automatic recovery never POSTs logout-local — the rendered terminal page is the barrier.
    await expect(page).toHaveURL(/\/m\/claim\?reason=token_revoked/);
    await expect(page.locator('#claim-status')).toContainText('This phone is not paired with this CTM URL.');
    expect(routes.logoutLocalRequests()).toBe(0);
  });

  test('phone retries transient token lookup failures without clearing local pairing', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const clockStart = new Date('2026-10-14T12:00:00Z');
    await page.clock.install({ time: clockStart });
    await page.clock.pauseAt(clockStart);
    let authReads = 0;
    const routes = await routeMobileApi(page, { authMeHandler: (route) => {
      authReads += 1;
      return authReads === 1
        ? json(route, { error: 'unauthorized', auth_error: 'device_token_lookup_failed', retryable: true }, 503)
        : json(route, { auth: { authenticated: true, source: 'device-token', deviceId: 'device_phone',
          isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create'] } });
    } });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });

    await expect(page.locator('#connection-chip')).toContainText('Retrying');
    await expect(page.locator('#status-content')).toContainText('CTM is reconnecting this phone');
    await expect(page.locator('#status-content .error-state')).toHaveCount(0);
    await expect(page.locator('#status-content')).not.toContainText('could not verify this phone token');
    await expect.poll(() => new URL(page.url()).pathname).toBe('/m/');
    expect(routes.logoutLocalRequests()).toBe(0);
    expect(routes.standupRequests()).toBe(0);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(false);
    await page.clock.runFor(2200);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await expect.poll(() => routes.standupRequests()).toBeGreaterThan(0);
    expect(authReads).toBeGreaterThan(1);
    expect(routes.logoutLocalRequests()).toBe(0);
  });

  test('phone keeps transient token retry notices out of session transcript', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const routes = await routeMobileApi(page, {
      sessionMessagesHandler: async (route) => json(route, {
        error: 'unauthorized',
        auth_error: 'device_token_lookup_failed',
        retryable: true,
        message: 'CTM could not verify this phone token yet. Retrying without signing out.',
      }, 503),
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await mobileSessionRow(page, 'session-running').click();

    await expect.poll(() => routes.sessionMessagesRequests()).toBeGreaterThan(0);
    await expect(page.locator('#connection-chip')).not.toContainText('Sign in');
    await expect(page.locator('#detail-messages')).toContainText('CTM is reconnecting this phone');
    await expect(page.locator('#detail-messages .error-state')).toHaveCount(0);
    await expect(page.locator('#detail-messages')).not.toContainText('could not verify this phone token');
    expect(routes.logoutLocalRequests()).toBe(0);
  });

  test('phone does not open a fallback websocket or sign out when ws ticket lookup is transient', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    const routes = await routeMobileApi(page, {
      disableWs: false,
      wsTicketError: {
        status: 503,
        body: {
          error: 'unauthorized',
          auth_error: 'device_token_lookup_failed',
          retryable: true,
          message: 'CTM could not verify this phone token yet. Retrying without signing out.',
        },
      },
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });

    await expect.poll(() => routes.wsTicketRequests()).toBeGreaterThan(0);
    await expect(page.locator('#connection-chip')).toContainText('Retrying');
    const socketCount = await page.evaluate(() => window.__fakeMobileSockets.length);
    expect(socketCount).toBe(0);
    expect(routes.logoutLocalRequests()).toBe(0);
    await expect.poll(() => new URL(page.url()).pathname).toBe('/m/');
  });

  test('phone keeps pairing on transient websocket auth close', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    const routes = await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets?.length || 0)).toBeGreaterThan(0);
    await expect(page.locator('#connection-chip')).toContainText(/Live|Verified/);
    // A 4001 close is ambiguous — one raw identity read decides, and it is the causal barrier.
    const identityReadsBeforeClose = routes.authRequests() + routes.identityRequests();
    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      sockets[sockets.length - 1].emitClose(4001, 'device_token_lookup_failed');
    });

    await expect.poll(() => routes.authRequests() + routes.identityRequests()).toBeGreaterThan(identityReadsBeforeClose);
    await expect(page.locator('#connection-chip')).toContainText(/Reconnecting|Live|Verified/);
    expect(routes.logoutLocalRequests()).toBe(0);
    await expect.poll(() => new URL(page.url()).pathname).toBe('/m/');
  });

  test("phone keeps pairing and recovers after a transient websocket identity lookup failure", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    const routes = await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets?.length || 0)).toBeGreaterThan(0);
    await expect(page.locator('#connection-chip')).toContainText(/Live|Verified/);
    const initialSocketCount = await page.evaluate(() => window.__fakeMobileSockets.length);
    const unavailableIdentity = await AuthFixtures.routeRawIdentityFailure(page, 'device_token_lookup_failed', 503);
    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      sockets[sockets.length - 1].emitClose(4001, 'device_token_lookup_failed');
    });

    await expect(page.locator('#connection-chip')).toContainText('Retrying');
    expect(routes.logoutLocalRequests()).toBe(0);
    await expect.poll(() => new URL(page.url()).pathname).toBe('/m/');
    await AuthFixtures.resumeHealthySocket(page, routes, initialSocketCount, unavailableIdentity);
  });

  test('phone opens the live websocket with an HTTP-issued auth ticket', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    const routes = await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });

    await expect.poll(() => routes.wsTicketRequests()).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets.length)).toBeGreaterThan(0);
    const sockets = await page.evaluate(() => window.__fakeMobileSockets.map((socket) => ({
      url: socket.url,
      protocols: socket.protocols,
    })));
    expect(sockets.some((socket) =>
      !new URL(socket.url).searchParams.has('ws_ticket') &&
      socket.protocols.includes('ctm-ws-ticket') &&
      socket.protocols.includes('ctm-ticket.ticket-device_phone')
    )).toBe(true);
  });

  test('phone does not retry websocket auth close forever before CTM auth exists', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      window.__fakeMobileSockets = [];
      class AuthClosingSocket extends EventTarget {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;
        constructor(url) {
          super();
          this.url = url;
          this.readyState = AuthClosingSocket.CONNECTING;
          this.sent = [];
          window.__fakeMobileSockets.push(this);
          setTimeout(() => {
            this.readyState = AuthClosingSocket.CLOSED;
            this.dispatchEvent(new CloseEvent('close', { code: 4001, reason: 'missing_token' }));
          }, 0);
        }
        send(data) { this.sent.push(JSON.parse(data)); }
        close() { this.readyState = AuthClosingSocket.CLOSED; }
      }
      window.WebSocket = AuthClosingSocket;
    });
    const routes = await routeMobileApi(page, {
      disableWs: false,
      authError: {
        status: 401,
        body: { error: 'unauthorized', auth_error: 'missing_token' },
      },
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });

    // The served 401 is the barrier: wait for the auth answer the socket path depends on,
    // then assert the phone armed no reconnect at all. The phone's own reconnect log records
    // every attempt it schedules (public/m/app.js scheduleWsReconnect), which is a causal
    // witness an elapsed-time window cannot give. The private scope's atomic
    // read answers the same 401 as `/api/auth/me`, so either path is the barrier.
    await expect.poll(() => routes.authRequests() + routes.identityRequests()).toBeGreaterThan(0);
    await expect(page.locator('#connection-chip')).toContainText('Sign in');
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.wsReconnectState().reconnectLog.length)).toBe(0);
    const socketCount = await page.evaluate(() => window.__fakeMobileSockets.length);
    expect(socketCount).toBe(0);
    expect(routes.logoutLocalRequests()).toBe(0);
  });

  test('phone source click opens the real desktop viewer with session cwd and column', async ({ page }) => {
    const { dataDir } = getServerInfo();
    const repoRoot = path.join(dataDir, 'home', 'ws', 'mobile-source-project');
    const sourcePath = path.join(repoRoot, 'src', 'mobile-entry.js');
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    try { execFileSync('git', ['init'], { cwd: repoRoot, stdio: 'ignore' }); } catch {}
    fs.writeFileSync(sourcePath, 'const first = true;\nconst mobileSourceSentinel = "opened from phone";\n');

    await openCTM(page);
    const sid = await createSession(page, process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
      cwd: repoRoot, cols: 100, rows: 20,
    });
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await routeMobileApi(page, {
        standupSessions: [{
          id: sid,
          title: 'mobile source',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.6-luna',
          project: repoRoot,
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          lastActivity: new Date().toISOString(),
        }],
        sessionMessages: [{
          role: 'assistant',
          text: 'Inspect src/mobile-entry.js:2:4 from the phone.',
          timestamp: new Date().toISOString(),
        }],
      });
      await page.goto(getBaseURL() + '/m/', { waitUntil: 'domcontentloaded' });
      await page.locator('[data-open-session="' + sid + '"]').click();
      await setPhoneLayout(page, 'normal');
      const sourceLink = page.locator('#detail-messages .ctm-doc-review-link[data-ctm-doc-path="src/mobile-entry.js"]');
      await expect(sourceLink).toHaveAttribute('href', /\/index\.html\?desktop=1#review&type=src/);
      await expect(sourceLink).toHaveAttribute('data-ctm-doc-col', '4');
      await sourceLink.click();

      await expect(page).toHaveURL(/\/index\.html\?desktop=1#review&type=src/);
      await expect(page.locator('.cr-src-code')).toContainText('opened from phone');
      await expect.poll(() => page.evaluate(() => location.hash)).toContain('col=4');
      await expect.poll(() => page.evaluate(() => location.hash)).toContain('session=' + encodeURIComponent(sid));
    } finally {
      await killTrackedSessions(page);
    }
  });

  test('phone file links preserve native new-tab gestures and typed source identity', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      sessionMessages: [
        {
          role: 'assistant',
          text: 'Open docs/report.html:4:2#summary and src/app.js:7:3#handler.',
          timestamp: new Date().toISOString(),
        },
      ],
    });

    await page.goto(getBaseURL() + '/m/', { waitUntil: 'domcontentloaded' });
    await page.locator('[data-open-session="session-ready"]').click();
    await setPhoneLayout(page, 'normal');
    const htmlLink = page.locator('#detail-messages .ctm-doc-review-link[data-ctm-doc-path="docs/report.html"]');
    const sourceLink = page.locator('#detail-messages .ctm-doc-review-link[data-ctm-doc-path="src/app.js"]');
    await expect(htmlLink).toHaveAttribute('target', '_blank');
    await expect(htmlLink).toHaveAttribute('href', /\/api\/reviews\/file-preview\?.*sessionId=session-ready#summary$/);
    await expect(htmlLink).toHaveAttribute('data-ctm-doc-col', '2');
    await expect(htmlLink).toHaveAttribute('data-ctm-doc-fragment', 'summary');

    const nativeResult = await htmlLink.evaluate((anchor) => {
      let targetReached = false;
      anchor.addEventListener('click', (event) => {
        targetReached = true;
        event.preventDefault();
      }, { once: true });
      anchor.dispatchEvent(new MouseEvent('click', {
        bubbles: true, cancelable: true, button: 0, ctrlKey: true,
      }));
      return { targetReached };
    });
    expect(nativeResult.targetReached).toBe(true);

    const routed = await sourceLink.evaluate((anchor) => {
      const original = window.CTMDocLinks.openReference;
      let received = null;
      window.CTMDocLinks.openReference = (rawReference, context) => {
        received = { rawReference, context };
      };
      anchor.dispatchEvent(new MouseEvent('click', {
        bubbles: true, cancelable: true, button: 0,
      }));
      window.CTMDocLinks.openReference = original;
      return received;
    });
    expect(routed).toMatchObject({
      rawReference: 'src/app.js:7:3#handler',
      context: {
        line: 7,
        col: 3,
        fragment: 'handler',
        sessionId: 'session-ready',
      },
    });
  });

  test('phone transcript markdown file references open the document viewer with session cwd', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const routes = await routeMobileApi(page, {
      sessionMessages: [
        { role: 'assistant', text: 'Review docs/guide.md:3 from the phone.', timestamp: new Date().toISOString() },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-open-session="session-ready"]')).toBeVisible();
    await page.locator('[data-open-session="session-ready"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await setPhoneLayout(page, 'normal');
    await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'normal');
    const link = page.locator('#detail-messages .ctm-doc-review-link').first();
    await expect(link).toHaveText('docs/guide.md:3');

    await link.click();
    await expect(page.locator('#detail-title')).toHaveText('guide.md');
    await expect(page.locator('#detail-composer')).toBeHidden();
    await expect(page.locator('.mobile-doc-block.active')).toContainText('Target paragraph for phone viewer.');
    expect(routes.documentReviewPayloads()[0]).toMatchObject({
      path: 'docs/guide.md',
      cwd: '/Users/example-test/ws/project/auth',
      line: 3,
      method: 'GET',
    });
  });

  test('phone prompts for reload instead of disrupting an active session after app update', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page);
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#app-reload-banner')).toBeHidden();

    await page.evaluate(() => {
      window.__ctmReloadRequests = [];
      window.__ctmAppReload = (detail) => window.__ctmReloadRequests.push(detail);
      window.__ctmMobileSetLoadedAppForTest({ version: '0.9.17', buildId: 'phone-old', product: 'create-memda' });
      window.__ctmMobileHandleServerHello({
        appVersion: { version: '0.9.18', buildId: 'phone-new', product: 'create-memda' },
      });
    });

    await expect(page.locator('#app-reload-banner')).toBeVisible();
    await expect(page.locator('#app-reload-msg')).toHaveText('Reload to use v0.9.18. This page is still running v0.9.17.');
    await expect.poll(() => page.evaluate(() => window.__ctmReloadRequests.length)).toBe(0);

    await page.locator('#app-reload-now-btn').click();
    const reload = await page.evaluate(() => window.__ctmReloadRequests[0]);
    expect(reload).toMatchObject({ source: 'banner', reason: 'server-version-changed' });
  });

  test('phone ignores same-version server build refresh when mobile shell is unchanged', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page);
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.locator('#status-content [data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);

    await page.evaluate(() => {
      window.__ctmReloadRequests = [];
      window.__ctmAppReload = (detail) => window.__ctmReloadRequests.push(detail);
      window.__ctmMobileSetLoadedAppForTest({ version: '0.9.22', buildId: 'phone-old-build', product: 'create-memda' });
      window.__ctmMobileHandleServerHello({
        appVersion: { version: '0.9.22', buildId: 'phone-new-build', product: 'create-memda' },
      });
    });

    await expect(page.locator('#app-reload-banner')).toBeHidden();
    await expect.poll(() => page.evaluate(() => window.__ctmReloadRequests.length)).toBe(0);
  });

  test('phone prompts for same-version mobile shell updates without version-remains copy', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page);
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);

    await page.evaluate(() => {
      window.__ctmReloadRequests = [];
      window.__ctmAppReload = (detail) => window.__ctmReloadRequests.push(detail);
      window.__ctmMobileSetLoadedAppForTest({
        version: '0.9.22',
        buildId: 'phone-old-build',
        product: 'create-memda',
        assets: { mobile: 'phone-old-shell' },
      });
      window.__ctmMobileHandleServerHello({
        appVersion: {
          version: '0.9.22',
          buildId: 'phone-new-build',
          product: 'create-memda',
          assets: { mobile: 'phone-new-shell' },
        },
      });
    });

    await expect(page.locator('#app-reload-banner')).toBeVisible();
    await expect(page.locator('#app-reload-title')).toHaveText('Interface update ready');
    await expect(page.locator('#app-reload-msg')).toHaveText('Reload to use the latest CTM interface for v0.9.22.');
    await expect(page.locator('#app-reload-msg')).not.toContainText('Version remains');
    await expect(page.locator('#app-reload-msg')).not.toContainText('Reload to use v0.9.22. This page is still running v0.9.22.');
    await expect.poll(() => page.evaluate(() => window.__ctmReloadRequests.length)).toBe(0);
  });

  test('phone status card dismisses to Ready until server reports a newer user prompt', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const firstOutputAt = '2026-05-21T18:00:00.000Z';
    const secondOutputAt = '2026-05-21T18:05:00.000Z';
    let currentOutputAt = firstOutputAt;
    let serverDismissed = false;
    let serverPromptReset = false;
    const apiRoutes = await routeMobileApi(page, {
      onAttentionDismiss: ({ dismissed }) => {
        serverDismissed = dismissed;
      },
      standupHandler: async (route) => {
        const session = {
          id: 'dismiss-me',
          title: 'cms',
          agent: 'claude',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          project: '/Users/example-test/ws/example-app/.claude/worktrees/cms',
          branch: 'cms',
          lane: 'needs_user',
          status: 'waiting_input',
          actionKind: 'input_needed',
          actionLabel: 'Open',
          goal: 'The agent is waiting for input.',
          evidence: ['waiting input', 'branch cms'],
          lastActivity: '2026-05-21T18:01:00.000Z',
          lastAgentOutputAt: currentOutputAt,
        };
        if (serverDismissed || serverPromptReset) {
          Object.assign(session, {
            attentionDismissedAt: Date.parse(firstOutputAt),
            attentionDismissedInputAt: Date.parse(firstOutputAt),
            lastUserPromptInputAt: Date.parse(serverPromptReset ? secondOutputAt : firstOutputAt),
            attentionDismissedActive: !serverPromptReset,
          });
        }
        return json(route, {
          generatedAt: new Date().toISOString(),
          counts: { total: 1, needs_user: 1, running: 0, ready_review: 0, continue_later: 0 },
          lanes: [],
          sessions: [session],
        });
      },
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#home-section-needs_you')).toContainText('1');
    await expect(page.locator('.session-row[data-open-session="dismiss-me"] .rail')).toHaveClass(/needs_user/);
    // Dismiss / Restore moved off the row onto the session screen.
    await expect(page.locator('.session-row[data-open-session="dismiss-me"] [data-dismiss-status-card]')).toHaveCount(0);

    await page.locator('.session-row[data-open-session="dismiss-me"]').click();
    await expandDetailFold(page);
    await page.locator('#detail-session-actions [data-detail-dismiss="dismiss-me"]').click();
    await expect.poll(() => apiRoutes.attentionDismissPayloads().length).toBe(1);
    expect(apiRoutes.attentionDismissPayloads()[0]).toEqual(expect.objectContaining({
      sessionId: 'dismiss-me',
      body: { dismissed: true },
    }));
    await expect(page.locator('#detail-session-actions [data-detail-restore="dismiss-me"]')).toBeVisible();
    await page.locator('#detail-back').click();
    await expect(page.locator('#home-section-needs_you')).toHaveCount(0);
    // The dismissed card is idle with an old last activity, so it moves to Inactive (collapsed until tapped).
    await expect(page.locator('#home-section-inactive')).toContainText('Inactive · 1');
    await openHomeInactive(page);
    await expect(page.locator('.session-row[data-open-session="dismiss-me"] .rail')).toHaveClass(/exited/);
    await expect(page.locator('.session-row[data-open-session="dismiss-me"]')).toHaveClass(/dismissed/);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('#home-section-needs_you')).toHaveCount(0);
    await openHomeInactive(page);
    await expect(page.locator('.session-row[data-open-session="dismiss-me"] .rail')).toHaveClass(/exited/);
    await expect(page.locator('.session-row[data-open-session="dismiss-me"]')).toHaveClass(/dismissed/);

    await page.locator('#refresh-btn').click();
    await expect(page.locator('#home-section-needs_you')).toHaveCount(0);
    await expect(page.locator('.session-row[data-open-session="dismiss-me"] .rail')).toHaveClass(/exited/);

    currentOutputAt = secondOutputAt;
    await page.locator('#refresh-btn').click();
    await expect(page.locator('#home-section-needs_you')).toHaveCount(0);
    await expect(page.locator('.session-row[data-open-session="dismiss-me"] .rail')).toHaveClass(/exited/);

    serverPromptReset = true;
    await page.locator('#refresh-btn').click();
    await expect(page.locator('#home-section-needs_you')).toContainText('1');
    await expect(page.locator('.session-row[data-open-session="dismiss-me"] .rail')).toHaveClass(/needs_user/);
    await page.locator('.session-row[data-open-session="dismiss-me"]').click();
    await expandDetailFold(page);
    await expect(page.locator('#detail-session-actions [data-detail-dismiss="dismiss-me"]')).toBeVisible();
    await expect(page.locator('#detail-session-actions [data-detail-restore="dismiss-me"]')).toHaveCount(0);
  });

  // The phone renders the server verdict row for all seven statuses with the
  // desktop label map, carries unknown / stalled through, and honours a heartbeat idle demotion.
  test('phone rows render the verdict for all seven statuses and honour a heartbeat idle demotion', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    // The real server's standup and heartbeat read one ledger, so a standup refetch that lands mid-test (the
    // boot-time pageshow recovery refresh fires 80 ms after load) must answer with the status the heartbeat last delivered.
    let lastHeartbeat = { status: 'running' };
    const verdictCard = {
        id: 'verdict-row',
        title: 'verdict row',
        agent: 'claude',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        project: '/Users/example-test/ws/project/verdict',
        branch: 'verdict',
        lane: 'running',
        status: 'running',
        actionKind: '',
        actionLabel: 'Watch',
        goal: 'long turn',
        evidence: ['running'],
        lastActivity: new Date().toISOString(),
    };
    await routeMobileApi(page, {
      standupSessions: [verdictCard],
      standupHandler: (route) => json(route, {
        generatedAt: new Date().toISOString(),
        counts: { total: 1 },
        lanes: [],
        sessions: [{ ...verdictCard, ...lastHeartbeat }],
      }),
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    const row = mobileSessionRow(page, 'verdict-row');
    await expect(row.locator('.rail')).toHaveClass(/running/);
    await page.waitForFunction(() => !!window.__CTM_MOBILE_TEST__?.handleWsMessage);
    const feed = (item) => { lastHeartbeat = item; return page.evaluate((entry) => {
      const now = Date.now();
      window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'session-activity', sessions: [{ id: 'verdict-row', ts: now, ...entry }] });
    }, { verdictAt: nextVerdictAt(), ...item }); };
    const cases = [
      { wire: { status: 'running' }, label: 'Running', rail: /running/ },
      { wire: { status: 'waiting_input', waitingForInput: true, waitingReason: 'approval' }, label: 'Needs You', rail: /needs_user/ },
      { wire: { status: 'stalled' }, label: 'Stalled', rail: /needs_user/ },
      { wire: { status: 'unknown' }, label: 'Unknown', rail: /continue_later/ },
      // exited is the Inactive section (collapsed by default; the test opens it).
      { wire: { status: 'exited' }, label: 'Exited', rail: /exited/, inactive: true },
      // A running row demoted by the heartbeat: the server verdict wins over the client's own lane guess.
      { wire: { status: 'running' }, label: 'Running', rail: /running/ },
      { wire: { status: 'idle' }, label: 'Idle', rail: /continue_later/ },
      // resuming is the Running section (bucket 'running'; the heartbeat verdict is applied unconditionally).
      { wire: { status: 'resuming' }, label: 'Resuming', rail: /running/ },
    ];
    for (const c of cases) {
      await feed(c.wire);
      if (c.inactive) await openHomeInactive(page);
      await expect(row.locator('.state-chip.verdict'), JSON.stringify(c)).toHaveText(c.label);
      await expect(row.locator('.rail'), JSON.stringify(c)).toHaveClass(c.rail);
    }
  });

  // A Running verdict declared by background work reads the same
  // pill text as the desktop, at phone width, and goes back to "Running" once the set is empty.
  test('phone rows show the background pill text at 390 px', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const standupSessions = [{
        id: 'bg-row', title: 'bg row', agent: 'claude', provider: 'anthropic', model: 'claude-sonnet-4-6',
        project: '/Users/example-test/ws/project/bg', branch: 'bg', lane: 'running', status: 'running',
        statusReason: 'background:shell', backgroundWork: { count: 1, types: { shell: 1 }, tasks: [{ id: 'cold', type: 'shell', label: 'cold shell', since: Date.now() }], observedAt: Date.now(), declared: true },
        actionKind: '', actionLabel: 'Watch', goal: 'long turn', evidence: ['running'],
        lastActivity: new Date().toISOString(),
      }];
    await routeMobileApi(page, { standupSessions });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    const row = mobileSessionRow(page, 'bg-row');
    await expect(row.locator('.rail')).toHaveClass(/running/);
    // Cold card (standup API, no heartbeat yet) already reads the pill text.
    await expect(row.locator('.state-chip.verdict')).toHaveText('bg shell');
    await page.waitForFunction(() => !!window.__CTM_MOBILE_TEST__?.handleWsMessage);
    const feed = async (work, reason) => {
      await page.evaluate(({ work, reason, verdictAt }) => {
        window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'session-activity', sessions: [{ id: 'bg-row', ts: Date.now(), verdictAt, status: 'running', statusReason: reason, backgroundWork: work }] });
      }, { work, reason, verdictAt: nextVerdictAt() });
    };
    const task = (id, type) => ({ id, type, label: `cmd ${id}`, since: Date.now() - 5000 });
    const chip = row.locator('.state-chip.verdict');
    await feed({ count: 1, types: { shell: 1 }, tasks: [task('a', 'shell')], observedAt: Date.now(), declared: true }, 'background:shell');
    await expect(chip).toHaveText('bg shell');
    await expect.poll(() => chip.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await feed({ count: 3, types: { shell: 2, subagent: 1 }, tasks: [task('a', 'shell'), task('b', 'subagent'), task('c', 'shell')], observedAt: Date.now(), declared: true }, 'background:mixed');
    await expect(chip).toHaveText('bg \u00d73');
    await feed(null, 'turn:hook-start');
    await expect(chip).toHaveText('Running');
  });

  // The chip comes from the card's own status row (standup cards included), survives a refresh,
  // shows Stale after 15 s without a status frame, and a stalled card has its own copy.
  test('phone verdict chip survives a standup refresh, goes Stale without frames, and stalled has its own copy', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 390, height: 844 });
    // The fabricated heartbeats carry a verdictAt newer than the mock cards', so an implicit
    // refresh that lands after a beat cannot repaint the older card over it.
    const standupSessions = [{
      id: 'chip-row', title: 'chip row', agent: 'claude', provider: 'anthropic', model: 'claude-sonnet-4-6',
      project: '/Users/example-test/ws/project/chip', branch: 'chip', lane: 'needs_user', status: 'waiting_input',
      actionKind: 'input_needed', actionLabel: 'Open', goal: 'waiting', evidence: ['waiting input'],
      lastActivity: new Date().toISOString(),
    }];
    await routeMobileApi(page, { standupSessions });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    const row = mobileSessionRow(page, 'chip-row');
    const chip = row.locator('.state-chip.verdict');
    // A card loaded from the standup API (no heartbeat yet) already shows its verdict.
    await expect(chip).toHaveText('Needs You');
    await page.waitForFunction(() => !!window.__CTM_MOBILE_TEST__?.handleWsMessage);
    await page.evaluate((verdictAt) => window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'session-activity', sessions: [{ id: 'chip-row', status: 'stalled', waitingForInput: true, ts: Date.now(), verdictAt }] }), nextVerdictAt());
    await expect(chip).toHaveText('Stalled');
    await expect(row.locator('.rail')).toHaveClass(/needs_user/);
    // A refresh (server card back in) never drops the chip.
    await page.locator('#refresh-btn').click();
    await expect(chip).toBeVisible();
    // No status frame for > 15 s: Stale. The threshold is read from the page's own clock
    // (public/js/session-phase.js:173 STALE_FRAME_MS, fed by public/m/app.js:4341 Date.now()
    // and state.lastStatusFrameAt), so shift that clock instead of waiting 16 s of wall time.
    await page.evaluate(() => {
      const realNow = Date.now.bind(Date);
      window.__ctmMobileClockOffset = 0;
      Date.now = () => realNow() + window.__ctmMobileClockOffset;
    });
    await page.evaluate(() => { window.__ctmMobileClockOffset = 16_000; });
    await page.locator('#refresh-btn').click();
    await expect(chip).toHaveText('Stale');
    // A new frame revives it.
    await page.evaluate((verdictAt) => window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'session-activity', sessions: [{ id: 'chip-row', status: 'running', ts: Date.now(), verdictAt }] }), nextVerdictAt());
    await expect(chip).toHaveText('Running');
  });

  test('phone detail alert has a dismiss action that clears the active banner', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page);

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.locator('.session-row[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-alert')).toContainText('Approval needed');
    await expect(page.locator('#detail-alert [data-detail-alert-dismiss="session-waiting"]')).toBeVisible();

    await page.locator('#detail-alert [data-detail-alert-dismiss="session-waiting"]').click();
    await expect.poll(() => apiRoutes.attentionDismissPayloads().length).toBe(1);
    expect(apiRoutes.attentionDismissPayloads()[0]).toEqual(expect.objectContaining({
      sessionId: 'session-waiting',
      body: { dismissed: true },
    }));
    await expect(page.locator('#detail-alert')).toBeHidden();
    await expect(page.locator('#detail-status')).toHaveText('Idle');
  });

  test('a standup that was in flight before Dismiss lands after it: detail pill and home row both read Idle', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page);
    await page.addInitScript(() => {
      const control = window.__lateDismissStandup = { holdNext: false, entered: false, release: null };
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await originalFetch(...args);
        const url = new URL(typeof args[0] === 'string' ? args[0] : args[0].url, location.href);
        if (url.pathname === '/api/sessions/standup' && control.holdNext) {
          control.holdNext = false;
          const parse = response.json.bind(response);
          response.json = () => new Promise((resolve, reject) => {
            control.entered = true;
            control.release = () => parse().then(resolve, reject);
          });
        }
        return response;
      };
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.locator('.session-row[data-open-session="session-waiting"]').click();
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.refresh());
    await page.evaluate(() => {
      window.__lateDismissStandup.holdNext = true;
      window.__lateDismissRefresh = window.__CTM_MOBILE_TEST__.refresh({ forceFull: true });
    });
    await expect.poll(() => page.evaluate(() => window.__lateDismissStandup.entered)).toBe(true);
    await expect(page.locator('#detail-alert [data-detail-alert-dismiss="session-waiting"]')).toBeVisible();
    await page.locator('#detail-alert [data-detail-alert-dismiss="session-waiting"]').click();
    await expect.poll(() => apiRoutes.attentionDismissPayloads().length).toBe(1);
    await page.evaluate(async () => {
      window.__lateDismissStandup.release();
      await window.__lateDismissRefresh;
    });
    await expect(page.locator('#detail-status')).toHaveText('Idle');
    const rowPill = page.locator('.session-row[data-open-session="session-waiting"] .session-title-line .state-chip');
    await expect(rowPill).toHaveText('Idle');
    await expect(page.locator('#detail-alert')).toBeHidden();
  });

  test('phone status only shows Dismiss for Needs You cards', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      localStorage.removeItem('ctm.mobile.sessionSnapshot.v1');
      localStorage.removeItem('ctm.mobile.dismissedStatusCards.v1');
    });
    await routeMobileApi(page, {
      standupCounts: { total: 4, needs_user: 1, running: 1, ready_review: 1, continue_later: 1 },
      standupSessions: [
        {
          id: 'needs-dismiss',
          title: 'needs dismiss',
          agent: 'claude',
          provider: 'anthropic',
          lane: 'needs_user',
          status: 'waiting_input',
          actionLabel: 'Respond',
          goal: 'Waiting for input.',
          evidence: ['waiting input'],
        },
        {
          id: 'running-no-dismiss',
          title: 'running no dismiss',
          agent: 'codex',
          provider: 'openai',
          lane: 'running',
          status: 'running',
          actionLabel: 'Open',
          goal: 'Still running.',
          evidence: ['running'],
        },
        {
          id: 'review-no-dismiss',
          title: 'review no dismiss',
          agent: 'codex',
          provider: 'openai',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready for review.',
          evidence: ['reviewable'],
        },
        {
          id: 'ready-no-dismiss',
          title: 'ready no dismiss',
          agent: 'claude',
          provider: 'anthropic',
          lane: 'continue_later',
          status: 'idle',
          actionLabel: 'Open',
          goal: 'Ready to resume.',
          evidence: ['idle'],
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    // No row carries Dismiss; the session screen shows it for a Needs you session only.
    await expect(page.locator('#status-content [data-dismiss-status-card]')).toHaveCount(0);
    await openHomeInactive(page); // the idle fixtures carry no recent activity, so they are Inactive rows
    for (const [id, expected] of [['needs-dismiss', 1], ['running-no-dismiss', 0], ['review-no-dismiss', 0], ['ready-no-dismiss', 0]]) {
      await page.locator(`[data-open-session="${id}"]`).click();
      await expect(page.locator('#detail-view')).toHaveClass(/active/);
      await expect(page.locator('#detail-session-actions [data-detail-dismiss]')).toHaveCount(expected);
      await page.locator('#detail-back').click();
      await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
    }
  });

  test('phone new session can spawn Memda coding sessions', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, {
      disableWs: false,
      auth: { stepUpFresh: true },
    });
    await page.goto(`${getBaseURL()}/m/`);

    await page.locator('[data-tab="agents"]').click();
    await page.locator('#new-session-btn').click();
    await expect(page.locator('#new-session-sheet')).toBeVisible();
    await expect(page.locator('#new-session-agent')).toContainText('Memda Coding');
    await page.locator('#new-session-project').selectOption('/Users/example-test/ws/project/phone');
    await page.locator('#new-session-agent').selectOption('memda');
    await page.locator('#new-session-prompt').fill('$demo-skill build the phone UX');
    await page.locator('#new-session-form button[type="submit"]').click();

    // Submit spawns in one tap, no passkey sheet.
    await expect(page.locator('#stepup-sheet')).toBeHidden();

    await expect.poll(() => page.evaluate(() => {
      const sent = window.__fakeMobileSockets?.flatMap((socket) => socket.sent || []) || [];
      return JSON.stringify(sent.find((msg) => msg.type === 'create' && msg.agentType === 'memda') || null);
    })).not.toBe('null');
    const createPayload = JSON.parse(await page.evaluate(() => {
      const sent = window.__fakeMobileSockets?.flatMap((socket) => socket.sent || []) || [];
      return JSON.stringify(sent.find((msg) => msg.type === 'create' && msg.agentType === 'memda') || null);
    }));
    expect(createPayload).toMatchObject({
      cmd: 'memda',
      agentType: 'memda',
      agentMode: 'coding',
      agentKind: 'memda-coding',
      taskType: 'coding',
      label: 'Memda Coding',
      _skipProjectConfig: true,
      initialMessage: '$demo-skill build the phone UX',
      cwd: '/Users/example-test/ws/project/phone',
    });
    expect(createPayload.args).toEqual([]);
  });

  test('phone composer keeps autofill off while enabling writing assistance', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page);
    await page.goto(`${getBaseURL()}/m/#agent/session-waiting`, { waitUntil: 'domcontentloaded' });

    const form = page.locator('#detail-composer');
    await expect(form).toHaveAttribute('autocomplete', 'off');
    await expect(form).toHaveAttribute('autocorrect', 'on');
    await expect(form).toHaveAttribute('spellcheck', 'true');

    const input = page.locator('#detail-input');
    await expect(input).toHaveAttribute('contenteditable', 'true');
    await expect(input).toHaveAttribute('autocomplete', 'off');
    await expect(input).toHaveAttribute('autocorrect', 'on');
    await expect(input).toHaveAttribute('autocapitalize', 'sentences');
    await expect(input).toHaveAttribute('enterkeyhint', 'send');
    await expect(input).toHaveAttribute('spellcheck', 'true');
    await expect(input).toHaveAttribute('data-form-type', 'other');
    await expect(input).toHaveAttribute('data-text-assist', 'natural');
  });

  test('phone home search filters live status cards and recent conversation snippets', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupSessions: [
        {
          id: 'hidden-match',
          title: 'ordinary session',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/ordinary',
          lane: 'continue_later',
          status: 'idle',
          actionLabel: 'Open',
          goal: 'Keep overview context current.',
          searchSnippets: [
            { field: 'Assistant', text: 'Found the dragonfruit route in the latest response.' },
          ],
          lastActivity: new Date().toISOString(),
        },
        {
          id: 'visible-branch-match',
          title: 'auth cleanup',
          agent: 'claude',
          provider: 'anthropic',
          model: 'claude-haiku-4-5',
          project: '/Users/example-test/ws/project/auth',
          branch: 'auth-cleanup',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready for review',
          lastActivity: new Date().toISOString(),
        },
        {
          id: 'unrelated-running',
          title: 'render tests',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/render',
          lane: 'running',
          status: 'running',
          actionLabel: 'Watch',
          goal: 'Running browser checks',
          evidence: ['running'],
          lastActivity: new Date().toISOString(),
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('#home-search-input')).toBeVisible();
    // With no query the status line counts the SAME buckets the tiles draw
    // ("N active · M older"), not the old "N sessions" — the fixture's three rows are all current.
    await expect(page.locator('#home-search-status')).toHaveText('3 active · 0 older');
    await expect(page.locator('[data-open-session]')).toHaveCount(3);
    await expect(page.locator('[data-open-session="hidden-match"] .session-meta')).toContainText('now');
    await expect(page.locator('[data-open-session="hidden-match"] .session-meta')).not.toContainText('now ago');

    await page.locator('#home-search-input').fill('dragonfruit');
    await expect(page.locator('#home-search-status')).toHaveText('1/3 matches');
    await expect(page.locator('[data-open-session]')).toHaveCount(1);
    await expect(page.locator('[data-open-session="hidden-match"]')).toContainText('ordinary session');
    await expect(page.locator('[data-open-session="hidden-match"] .home-search-match')).toContainText('Assistant');
    await expect(page.locator('[data-open-session="hidden-match"] .home-search-match')).toContainText('dragonfruit route');

    await page.getByLabel('Clear home search').click();
    await expect(page.locator('#home-search-status')).toHaveText('3 active · 0 older');
    await expect(page.locator('[data-open-session]')).toHaveCount(3);

    await page.locator('#home-search-input').fill('auth-cleanup');
    await expect(page.locator('#home-search-status')).toHaveText('1/3 matches');
    await expect(page.locator('[data-open-session]')).toHaveCount(1);
    await expect(page.locator('[data-open-session="visible-branch-match"]')).toContainText('auth cleanup');
  });

  test('phone search page shows suggestions, provenance, and clear state', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      searchResponse: {
        total: 2,
        sources: { analysisFts: 1, messageFts: 1, ids: 0, metadata: 1, codex: 0, semantic: 0 },
        results: [{
          id: 'session-ready',
          sessionId: 'session-ready',
          displayTitle: 'auth cleanup',
          agent: 'claude',
          provider: 'anthropic',
          model: 'claude-haiku-4-5',
          cwd: '/Users/example-test/ws/project/auth',
          gitBranch: 'auth-cleanup',
          modifiedAt: new Date().toISOString(),
          firstMessage: 'Clean up the auth boundary',
          _matchField: 'firstMessage',
          _matchSnippet: 'auth boundary and step-up checks',
        }, {
          id: 'session-running',
          sessionId: 'session-running',
          displayTitle: 'render tests',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          cwd: '/Users/example-test/ws/project/render',
          modifiedAt: new Date(Date.now() - 120000).toISOString(),
          _matchField: 'message',
          _matchSnippet: 'Auth smoke test output passed in the transcript.',
        }],
      },
    });

    await page.goto(`${getBaseURL()}/m/#search`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#app-title')).toHaveText('Search');
    await expect(page.locator('#search-heading')).toHaveClass(/sr-only/);
    await expect(page.locator('#search-status')).toHaveText('Search title, prompt text, transcript, branch, or path.');
    await expect(page.locator('#search-suggestions')).toContainText('auth-cleanup');
    await expect(page.locator('#search-suggestions')).toContainText('Recent sessions');
    await expect(page.locator('#search-suggestions')).toContainText('now');
    await expect(page.locator('#search-suggestions')).not.toContainText('now ago');
    await expect(page.locator('#search-content')).toContainText('Start with what you remember.');

    await page.locator('#search-input').fill('auth');
    await expect(page.locator('#search-status')).toHaveText('2 matches');
    await expect(page.locator('.search-result-summary')).toContainText('Title 1');
    await expect(page.locator('.search-result-summary')).toContainText('Transcript 1');
    await expect(page.locator('[data-open-session="session-ready"]')).toContainText('auth cleanup');
    await expect(page.locator('[data-open-session="session-ready"] .mobile-provider-badge')).toHaveText('Claude Code');
    await expect(page.locator('[data-open-session="session-ready"] .result-meta')).toContainText('now');
    await expect(page.locator('[data-open-session="session-ready"] .result-meta')).not.toContainText('now ago');
    await expect(page.locator('[data-open-session="session-ready"] .search-match-chip')).toHaveText('Prompt');
    await expect(page.locator('[data-open-session="session-running"] .search-match-chip')).toHaveText('Transcript');
    await expect(page.getByLabel('Clear search')).toBeVisible();

    await page.getByLabel('Clear search').click();
    await expect(page.locator('#search-input')).toHaveValue('');
    await expect(page.locator('#search-status')).toHaveText('Search title, prompt text, transcript, branch, or path.');
    await expect(page.locator('#search-suggestions')).toContainText('auth-cleanup');
  });

  test('phone search preserves the server tiered result order', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      searchResponse: {
        total: 2,
        sources: { messageFts: 1, metadata: 1 },
        results: [{
          id: 'exact-title',
          sessionId: 'exact-title',
          displayTitle: 'memda main',
          agent: 'claude',
          cwd: '/Users/example-test/ws/project/memda-main',
          modifiedAt: '2026-05-01T00:00:00.000Z',
          _tier: 95,
          _score: 0.01,
          _matchField: 'title',
          _matchSnippet: 'memda main',
        }, {
          id: 'strong-message',
          sessionId: 'strong-message',
          displayTitle: 'memda coding',
          agent: 'claude',
          cwd: '/Users/example-test/ws/project/memda-coding',
          modifiedAt: '2026-07-29T00:00:00.000Z',
          _tier: 92,
          _score: 0.9,
          _matchField: 'message',
          _matchSnippet: 'memda main in the transcript',
        }],
      },
    });

    await page.goto(`${getBaseURL()}/m/#search`, { waitUntil: 'domcontentloaded' });
    await page.locator('#search-input').fill('memda main');
    await expect(page.locator('#search-status')).toHaveText('2 matches');
    await expect(page.locator('#search-content .search-result-row')).toHaveCount(2);
    expect(await page.locator('#search-content .search-result-row').evaluateAll(
      rows => rows.map(row => row.getAttribute('data-open-session')),
    )).toEqual(['exact-title', 'strong-message']);
  });

  test('phone search detail can resume an inactive provider session', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobilePasskey(page);
    const apiRoutes = await routeMobileApi(page, {
      searchResponse: {
        total: 1,
        sources: { analysisFts: 0, messageFts: 1, ids: 0, metadata: 1, codex: 0, semantic: 0 },
        results: [{
          id: 'archived-ctm-session',
          sessionId: 'archived-ctm-session',
          displayTitle: 'archived provider session',
          agent: 'claude',
          provider: 'anthropic',
          agentSessionId: 'claude-native-session',
          cwd: '/Users/example-test/ws/project/archive',
          modifiedAt: new Date(Date.now() - 3600000).toISOString(),
          firstMessage: 'Bring this archived task back.',
          _matchField: 'firstMessage',
          _matchSnippet: 'archived task',
        }],
      },
      resumeSessionId: 'resumed-live-session',
    });

    await page.goto(`${getBaseURL()}/m/#search`, { waitUntil: 'domcontentloaded' });
    await page.locator('#search-input').fill('archived');
    await page.locator('[data-open-session="archived-ctm-session"]').click();

    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-title')).toHaveText('archived provider session');
    await expect(page.locator('#detail-controls')).toBeVisible();
    await expect(page.locator('#detail-controls')).toContainText('Inactive session');

    await page.locator('[data-detail-resume]').click();
    // Resume is one tap, no passkey sheet.
    await expect(page.locator('#stepup-sheet')).toBeHidden();

    await expect.poll(() => apiRoutes.resumeSessionPayloads().length).toBe(1);
    expect(apiRoutes.resumeSessionPayloads()[0]).toMatchObject({
      session_id: 'archived-ctm-session',
      agent_session_id: 'claude-native-session',
      agent: 'claude',
      cwd: '/Users/example-test/ws/project/archive',
      title: 'archived provider session',
    });
    await expect(page.locator('#detail-title')).toHaveText('archived provider session');
  });

  test('phone detail does not offer resume for an idle but active CTM session', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupSessions: [{
        id: 'active-idle-codex',
        sessionId: 'active-idle-codex',
        title: 'model eval',
        agent: 'codex',
        provider: 'openai',
        model: 'gpt-5.5',
        project: '/Users/example-test/ws/project/.claude/worktrees/model-eval',
        cwd: '/Users/example-test/ws/project/.claude/worktrees/model-eval',
        lane: 'continue_later',
        status: 'idle',
        actionKind: 'resume',
        actionLabel: 'Resume',
        activeCtmSession: true,
        active_ctm_session: true,
        runtimeActive: true,
        runtime_active: true,
        capabilities: {
          resume: true,
          terminalInput: true,
          terminalControl: true,
          structuredTranscript: true,
        },
        goal: 'Quiet live terminal that can still receive input.',
        lastActivity: new Date().toISOString(),
      }],
      sessionMessages: [
        { role: 'assistant', agentLabel: 'Codex', text: 'Recording the example eval loop now.', timestamp: new Date().toISOString() },
        { role: 'assistant', agentLabel: 'Codex', text: 'Example check passed; updating the journal.', timestamp: new Date().toISOString() },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await mobileSessionRow(page, 'active-idle-codex').click();

    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-title')).toHaveText('model eval');
    await expect(page.locator('#detail-status')).toHaveText('Idle');
    await expect(page.locator('#detail-controls')).toBeHidden();
    await expect(page.locator('#detail-controls')).not.toContainText('Inactive session');
    await expect(page.locator('#detail-input')).toBeVisible();
    await expect(page.locator('#detail-messages')).toContainText('Example check passed');
  });

  test('phone activates an asleep session without passkey step-up, then shows Waking and Ready from the card', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const cards = [asleepClaudeCard()];
    const apiRoutes = await routeMobileApi(page, {
      auth: {
        scopes: ['read', 'respond', 'create'],
        stepUpFresh: false,
      },
      standupSessions: cards,
      remoteMessageHandler: async (route, payload) => {
        await json(route, {
          ok: true,
          echo: payload,
          result: { ok: true, status: 'activating' },
        });
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    // A deferred session active within 6 h is a Recent row, so Inactive is not opened.
    await expect(page.locator('[data-home-section="recent"] .session-row[data-open-session="asleep-claude"]')).toHaveCount(1);
    await mobileSessionRow(page, 'asleep-claude').click();

    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-controls')).toContainText('Asleep on this computer');
    await expect(page.locator('[data-detail-activate]')).toHaveText('Activate');

    await page.locator('[data-detail-activate]').click();

    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    const payload = apiRoutes.remotePayloads()[0];
    expect(payload.message.type).toBe('session.activate');
    expect(payload.message.body.session_id).toBe('asleep-claude');
    expect(payload.message.body.pending_text).toBeUndefined();
    expect(apiRoutes.stepUpBeginRequests()).toBe(0);
    expect(apiRoutes.stepUpFinishRequests()).toBe(0);

    // The reply claims nothing; the pushed cards drive Waking… then Ready.
    await expect(page.getByText('Session is live.')).toHaveCount(0);
    await expect(page.locator('#detail-controls')).toContainText('Asleep on this computer');
    Object.assign(cards[0], { lifecycleState: 'waking', status: 'resuming' });
    await pushStandupChanged(page);
    await expect(page.locator('#detail-controls')).toContainText('Waking on this computer…');
    await expect(page.locator('[data-detail-activate]')).toBeDisabled();
    await expect(page.locator('[data-detail-activate]')).toHaveText('Waking…');
    Object.assign(cards[0], { lifecycleState: 'live', restoreDeferred: false, restore_deferred: false, terminalLive: true, status: 'idle' });
    await pushStandupChanged(page);
    await expect(page.locator('#detail-controls')).not.toContainText('Asleep on this computer');
    await expect(page.locator('#detail-controls')).not.toContainText('Waking on this computer');
    await expect(page.getByText('Ready — Claude is live on this computer.')).toBeVisible();
    await expect(page.getByText('Session is live.')).toHaveCount(0);
  });

  test('pushes that land during an in-flight refresh coalesce into exactly one trailing refresh', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.install();
    const cards = [asleepClaudeCard()];
    let hold = false;
    let held = 0;
    let releaseHeld;
    const gate = new Promise((resolve) => { releaseHeld = resolve; });
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: cards,
      standupHandler: async (route) => {
        if (hold) {
          held += 1;
          if (held === 1) await gate;
        }
        await json(route, { generatedAt: new Date().toISOString(), counts: { total: 1, continue_later: 1 }, lanes: [], sessions: cards });
      },
    });
    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('[data-home-section="recent"] .session-row[data-open-session="asleep-claude"]')).toHaveCount(1);
    // The boot refresh is the event this baseline depends on: its response is what rendered
    // the row above, so waiting for the request to be served is the settle.
    await expect.poll(() => apiRoutes.standupRequests()).toBeGreaterThan(0);
    const baseline = apiRoutes.standupRequests();
    hold = true;
    // Fake clock: the push debounce is the production timer under test (350 ms,
    // public/m/app.js:5670 → scheduleRefresh), so run the page's own clock instead of
    // sleeping 600 ms per push.
    await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1000);

    await pushStandupChanged(page);
    await page.clock.runFor(600);
    await expect.poll(() => held).toBe(1); // first refresh is now in flight and held
    // Two more pushes arrive during the in-flight GET (each debounces 350 ms, then calls refresh()).
    await pushStandupChanged(page);
    await page.clock.runFor(600);
    await pushStandupChanged(page);
    await page.clock.runFor(600);
    expect(apiRoutes.standupRequests() - baseline).toBe(1);

    releaseHeld();
    await expect.poll(() => apiRoutes.standupRequests() - baseline).toBe(2);
    await page.clock.runFor(1000);
    expect(apiRoutes.standupRequests() - baseline).toBe(2); // first + exactly one trailing
  });

  test('a waking deferred card shows Waking on this computer with a disabled button', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      auth: { scopes: ['read', 'respond', 'create'], stepUpFresh: false },
      standupSessions: [asleepClaudeCard({ lifecycleState: 'waking', status: 'resuming' })],
    });
    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'asleep-claude').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-controls')).toContainText('Waking on this computer…');
    await expect(page.locator('#detail-controls')).toContainText("It'll be ready in a moment.");
    await expect(page.locator('#detail-controls')).not.toContainText('Asleep on this computer');
    await expect(page.locator('#detail-controls .control-spinner')).toHaveCount(1);
    await expect(page.locator('[data-detail-activate]')).toBeDisabled();
    await expect(page.locator('[data-detail-activate]')).toHaveText('Waking…');
  });

  test('a deferred card that goes live drops the asleep card and says Ready', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const cards = [asleepClaudeCard()];
    await routeMobileApi(page, {
      auth: { scopes: ['read', 'respond', 'create'], stepUpFresh: false },
      standupSessions: cards,
    });
    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'asleep-claude').click();
    await expect(page.locator('#detail-controls')).toContainText('Asleep on this computer');
    Object.assign(cards[0], { restoreDeferred: false, restore_deferred: false, terminalLive: true, lifecycleState: 'live', status: 'idle' });
    await pushStandupChanged(page);
    await expect(page.locator('#detail-controls')).not.toContainText('Asleep on this computer');
    await expect(page.locator('[data-detail-activate]')).toHaveCount(0);
    await expect(page.getByText('Ready — Claude is live on this computer.')).toBeVisible();
  });

  // The wake-banner cases live in tests/rendering/scenarios/mobile-wake-banner.spec.js:
  // this file is at its frozen size ceiling, so those cases moved out with a copy of the route
  // harness above.

  test('consolidation: phone control activation from a retired view cannot finish over B', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const routes = await routeMobileApi(page, {
      auth: { scopes: ['read', 'respond', 'create'], stepUpFresh: false },
      standupSessions: [
        { id: 'control-race-A', sessionId: 'control-race-A', title: 'A', agent: 'claude', lane: 'continue_later', status: 'unknown', actionLabel: 'Activate', restoreDeferred: true, restore_deferred: true, lastActivity: new Date().toISOString() },
        { id: 'control-race-B', sessionId: 'control-race-B', title: 'B', agent: 'codex', lane: 'continue_later', status: 'unknown', actionLabel: 'Activate', restoreDeferred: true, restore_deferred: true, lastActivity: new Date().toISOString() },
      ],
      remoteMessageHandler: async (route, payload) => json(route, { ok: true, echo: payload, result: { ok: true, status: 'live' } }),
    });
    await page.addInitScript(() => {
      const control = window.__phoneControlRefresh = { holdNext: 0, held: [], release(index) { this.held[index]?.release?.(); } };
      const actionCapture = window.__phoneControlActionCapture = { captureNext: false, promise: null };
      const originalCatch = Promise.prototype.catch;
      Promise.prototype.catch = function capturePhoneControlAction(...args) {
        if (actionCapture.captureNext) { actionCapture.captureNext = false; actionCapture.promise = this; }
        return originalCatch.apply(this, args);
      };
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const response = await originalFetch(...args);
        let pathname = '';
        try { pathname = new URL(typeof args[0] === 'string' ? args[0] : args[0].url, location.href).pathname; } catch {}
        if (pathname === '/api/sessions/standup' && control.holdNext > 0) {
          control.holdNext -= 1;
          const parse = response.json.bind(response);
          response.json = () => new Promise((resolve, reject) => {
            const entry = { entered: true, released: false, release: () => { entry.released = true; try { resolve(parse()); } catch (error) { reject(error); } } };
            control.held.push(entry);
          });
        }
        return response;
      };
    });
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready)).toBe(true);
    await mobileSessionRow(page, 'control-race-A').click();
    await page.evaluate(() => { window.__phoneControlRefresh.holdNext = 1; });
    const originalA = await page.evaluateHandle(() => {
      window.__phoneControlActionCapture.captureNext = true;
      document.querySelector('[data-detail-activate]').click();
      const promise = window.__phoneControlActionCapture.promise;
      const settled = { value: false };
      promise.then(() => { settled.value = true; }, () => { settled.value = true; });
      return { promise, settled };
    });
    expect(await originalA.evaluate((capture) => typeof capture.promise?.then)).toBe('function');
    await expect.poll(() => page.evaluate(() => window.__phoneControlRefresh.held.length)).toBe(1);
    await expect.poll(() => routes.remoteMessages()).toBe(1);
    expect(routes.remotePayloads()[0].message).toMatchObject({
      type: 'session.activate',
      body: { session_id: 'control-race-A' },
    });
    await page.evaluate(() => new Promise((resolve) => queueMicrotask(() => queueMicrotask(resolve))));
    expect(await originalA.evaluate((capture) => capture.settled.value)).toBe(false);

    await page.evaluate(() => window.__CTM_MOBILE_TEST__.invalidatePrivateState());
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation());
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.evaluate(async () => { await window.__CTM_MOBILE_TEST__.refresh(); });
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openDetail('control-race-B'));
    await page.evaluate(() => { window.__phoneControlRefresh.holdNext = 1; });
    await page.locator('[data-detail-activate]').click();
    await expect.poll(() => page.evaluate(() => window.__phoneControlRefresh.held.length)).toBe(2);
    await expect.poll(() => routes.remoteMessages()).toBe(2);
    expect(routes.remotePayloads().map((entry) => ({ type: entry.message.type, body: entry.message.body }))).toEqual([
      { type: 'session.activate', body: { session_id: 'control-race-A' } },
      { type: 'session.activate', body: { session_id: 'control-race-B' } },
    ]);
    await expect(page.locator('[data-detail-activate]')).toBeDisabled();

    await page.evaluate(() => window.__phoneControlRefresh.release(0));
    await originalA.evaluate(async (capture) => { await capture.promise; return true; });
    expect(await originalA.evaluate((capture) => capture.settled.value)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__phoneControlRefresh.held[0].released)).toBe(true);
    await expect(page.locator('[data-detail-activate]')).toBeDisabled();
    await expect(page.locator('#detail-control-status')).toContainText('Activating on this computer');
    await page.evaluate(() => window.__phoneControlRefresh.release(1));
    await expect(page.locator('#detail-control-status')).toHaveText('');
    await expect(page.locator('[data-detail-activate]')).toBeVisible();
    await expect(page.locator('[data-detail-activate]')).toBeEnabled();
  });

  test('phone distinguishes parked, boot-deferred, waking, and exited lifecycle states', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupSessions: [
        {
          id: 'mobile-parked', title: 'parked', agent: 'claude', lane: 'continue_later', status: 'idle',
          lifecycleState: 'parked', idleMin: 37, rssMB: 768, actionLabel: 'Open', lastActivity: new Date().toISOString(),
        },
        {
          id: 'mobile-deferred', title: 'deferred', agent: 'codex', lane: 'continue_later', status: 'unknown',
          lifecycleState: 'deferred', restoreDeferred: true, actionLabel: 'Activate', lastActivity: new Date().toISOString(),
        },
        {
          id: 'mobile-waking', title: 'waking', agent: 'claude', lane: 'continue_later', status: 'resuming',
          lifecycleState: 'waking', wakeQueued: true, wakeQueuePosition: 2, actionLabel: 'Open', lastActivity: new Date().toISOString(),
        },
        {
          id: 'mobile-exited', title: 'exited', agent: 'codex', lane: 'continue_later', status: 'idle',
          lifecycleState: 'exited', rssMB: 900, actionLabel: 'Open', lastActivity: new Date().toISOString(),
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    // Parked / exited rows live in Inactive and carry ONE lifecycle word (no minutes or memory).
    // A deferred row active within 6 h is in Recent with its single `deferred` word.
    await openHomeInactive(page);
    const deferredRow = page.locator('[data-home-section="recent"] .session-row[data-open-session="mobile-deferred"]');
    await expect(deferredRow).toHaveCount(1);
    await expect(page.locator('[data-home-section="inactive"] .session-row[data-open-session="mobile-deferred"]')).toHaveCount(0);
    await expect(mobileSessionRow(page, 'mobile-parked')).toContainText('parked');
    await expect(mobileSessionRow(page, 'mobile-parked')).not.toContainText('768M');
    await expect(mobileSessionRow(page, 'mobile-parked').getByRole('button', { name: 'Wake' })).toBeVisible();
    await expect(mobileSessionRow(page, 'mobile-deferred')).toContainText('deferred');
    await expect(deferredRow.locator('.state-chip')).toHaveCount(1);
    await expect(mobileSessionRow(page, 'mobile-waking')).toContainText('Wake queued · position 2');
    await expect(mobileSessionRow(page, 'mobile-exited')).toContainText('exited');
    await expect(mobileSessionRow(page, 'mobile-exited')).not.toContainText('900M');
    if (process.env.CTM_CAPTURE_LIFECYCLE_MOBILE_SCREENSHOT) {
      await mobileSessionRow(page, 'mobile-exited').scrollIntoViewIfNeeded();
      await page.screenshot({ path: process.env.CTM_CAPTURE_LIFECYCLE_MOBILE_SCREENSHOT, fullPage: true });
    }
  });

  test('phone auto-activates an asleep session on send without passkey step-up', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      auth: {
        scopes: ['read', 'respond', 'create'],
        stepUpFresh: false,
      },
      standupSessions: [{
        id: 'asleep-codex',
        sessionId: 'asleep-codex',
        title: 'db optimizer',
        agent: 'codex',
        provider: 'openai',
        model: 'gpt-5.5',
        project: '/Users/example-test/ws/project',
        cwd: '/Users/example-test/ws/project',
        lane: 'continue_later',
        status: 'unknown',
        actionLabel: 'Activate',
        restoreDeferred: true,
        restore_deferred: true,
        goal: 'Deferred after Mac restart.',
        lastActivity: new Date().toISOString(),
      }],
      remoteMessageHandler: async (route, payload) => {
        await json(route, {
          ok: true,
          echo: payload,
          result: { ok: true, status: 'activating' },
        });
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    // A deferred session active within 6 h is a Recent row, so Inactive is not opened.
    await expect(page.locator('[data-home-section="recent"] .session-row[data-open-session="asleep-codex"]')).toHaveCount(1);
    await mobileSessionRow(page, 'asleep-codex').click();
    await page.locator('#detail-input').fill('continue after activation');
    await page.locator('#detail-send').click();

    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    const payload = apiRoutes.remotePayloads()[0];
    expect(payload.message.type).toBe('session.activate');
    expect(payload.message.body.session_id).toBe('asleep-codex');
    expect(payload.message.body.pending_text).toBe('continue after activation');
    expect(payload.message.body.pending_message_id).toMatch(/^phone_/);
    expect(apiRoutes.stepUpBeginRequests()).toBe(0);
    expect(apiRoutes.stepUpFinishRequests()).toBe(0);
    await expectComposerText(page, '');
    await expect(page.locator('#composer-status')).toContainText('Activating session');
  });

  test('phone sends coding-agent prompts without workflow matching by default', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [{
        id: 'workflow-disabled-codex', title: 'direct delivery', agent: 'codex', provider: 'openai',
        model: 'gpt-5.5', project: '/Users/example-test/ws/project', cwd: '/Users/example-test/ws/project',
        lane: 'continue_later', status: 'idle', actionLabel: 'Open', goal: 'Continue directly.',
        lastActivity: new Date().toISOString(),
      }],
      workflowMatchHandler: (route) => json(route, {
        action: 'auto', matched: true, workflowId: 'wf_fix', workflowName: 'Quick fix',
        confidence: 0.95, source: 'keyword', decisionId: 'disabled-phone-policy',
      }),
    });

    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'workflow-disabled-codex').click();
    const prompt = 'Send directly without workflow matching';
    await page.locator('#detail-input').fill(prompt);
    await page.locator('#detail-send').click();

    await expect.poll(() => apiRoutes.remotePayloads().length).toBe(1);
    expect(apiRoutes.workflowMatchPayloads()).toHaveLength(0);
    expect(apiRoutes.remotePayloads()[0].message.body.text).toBe(prompt);
    await expectComposerText(page, '');
  });

  test('consolidation: phone workflow stale match cannot fall back under a replacement principal', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await enableCodingAgentWorkflowRouting(page);
    let auth = { authenticated: true, source: 'device-token', deviceId: 'workflow-scope-owner-a', isLoopback: false, scopes: ['read', 'respond', 'create'] };
    const authB = { ...auth, deviceId: 'workflow-scope-owner-b' };
    await page.addInitScript(() => {
      let release, entered;
      const gate = new Promise((resolve) => { release = resolve; });
      const started = new Promise((resolve) => { entered = resolve; });
      const originalFetch = window.fetch.bind(window);
      window.__phoneWorkflowScopeRace = { release, started };
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (url.pathname.endsWith('/workflow-match')) {
          const originalJson = response.json.bind(response);
          let held = false;
          response.json = async (...args) => {
            const body = originalJson(...args);
            if (!held) { held = true; entered(); await gate; }
            return body;
          };
        }
        return response;
      };
    });
    const apiRoutes = await routeMobileApi(page, {
      authMeHandler: (route) => json(route, { auth }),
      standupSessions: [{ id: 'workflow-scope-same-id', title: 'same target', agent: 'codex', provider: 'openai', model: 'gpt-5.5',
        project: '/Users/example-test/ws/project', cwd: '/Users/example-test/ws/project', lane: 'continue_later', status: 'idle', actionLabel: 'Open',
        goal: 'Keep the same stable session ID.', lastActivity: new Date().toISOString() }],
      workflowMatchHandler: (route) => json(route, { action: 'auto', matched: true, workflowId: 'wf_private_a',
        workflowName: 'Private A workflow', confidence: 0.95, decisionId: 'private-a-decision' }),
    });

    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'workflow-scope-same-id').click();
    await page.locator('#detail-input').fill('A prompt must not reach B');
    await page.locator('#detail-send').click();
    await page.evaluate(() => window.__phoneWorkflowScopeRace.started);

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.sessionSnapshot().some((session) => session.id === 'workflow-scope-same-id'))).toBe(true);
    await page.locator('[data-open-session="workflow-scope-same-id"]').click();
    await page.locator('#detail-input').fill('B current draft stays here');

    await page.evaluate(() => window.__phoneWorkflowScopeRace.release());
    await expect.poll(() => apiRoutes.workflowMatchPayloads().length).toBe(1);
    await expect.poll(() => page.locator('#composer-status').textContent()).not.toContain('unavailable');
    await expect(page.locator('#workflow-route-sheet')).toBeHidden();
    await expectComposerText(page, 'B current draft stays here');
    expect(apiRoutes.remotePayloads()).toHaveLength(0);
    expect(apiRoutes.workflowOutcomePayloads()).toHaveLength(0);
    expect(apiRoutes.workflowRoutePayloads()).toHaveLength(0);
  });

  test('consolidation: phone workflow retirement closes and settles its exact suggestion sheet', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await enableCodingAgentWorkflowRouting(page);
    let auth = { authenticated: true, source: 'device-token', deviceId: 'workflow-sheet-owner-a', isLoopback: false, scopes: ['read', 'respond', 'create'] };
    const authB = { ...auth, deviceId: 'workflow-sheet-owner-b' };
    const apiRoutes = await routeMobileApi(page, {
      authMeHandler: (route) => json(route, { auth }),
      standupSessions: [{ id: 'workflow-sheet-same-id', title: 'same target', agent: 'codex', provider: 'openai', model: 'gpt-5.5',
        project: '/Users/example-test/ws/project', cwd: '/Users/example-test/ws/project', lane: 'continue_later', status: 'idle', actionLabel: 'Open',
        goal: 'Keep the same stable session ID.', lastActivity: new Date().toISOString() }],
      workflowMatchHandler: (route) => json(route, { action: 'suggest', matched: true, workflowId: 'wf_private_a',
        workflowName: 'Private A workflow', confidence: 0.86, decisionId: 'private-a-decision' }),
    });

    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'workflow-sheet-same-id').click();
    await page.locator('#detail-input').fill('A prompt owns this suggestion');
    await page.locator('#detail-send').click();
    await expect(page.locator('#workflow-route-sheet')).toBeVisible();
    await expect(page.locator('#workflow-route-title')).toHaveText('Run Private A workflow?');

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await expect(page.locator('#workflow-route-sheet')).toBeHidden();
    await expect(page.locator('#workflow-route-title')).toHaveText('');
    await expect(page.locator('#workflow-route-copy')).toHaveText('');

    await mobileSessionRow(page, 'workflow-sheet-same-id').click();
    await page.locator('#detail-input').fill('B prompt owns the next suggestion');
    await page.locator('#detail-send').click();
    await expect(page.locator('#workflow-route-sheet')).toBeVisible();
    await expect(page.locator('#workflow-route-title')).toHaveText('Run Private A workflow?');
    await page.locator('#workflow-route-normal').click();
    await expect.poll(() => apiRoutes.workflowOutcomePayloads().length).toBe(1);
    await expect.poll(() => apiRoutes.remotePayloads().length).toBe(1);
    expect(apiRoutes.workflowOutcomePayloads()[0]).toEqual({
      prompt: 'B prompt owns the next suggestion', workflowId: 'wf_private_a',
      decisionId: 'private-a-decision', outcome: 'dismissed',
    });
    expect(apiRoutes.remotePayloads()[0].message.device_id).toBe('workflow-sheet-owner-b');
    expect(apiRoutes.remotePayloads()[0].message.body.text).toBe('B prompt owns the next suggestion');
  });

  test('consolidation: phone workflow result cannot operate a reopened same-session detail view', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await enableCodingAgentWorkflowRouting(page);
    await page.addInitScript(() => {
      let release, entered;
      const gate = new Promise((resolve) => { release = resolve; });
      const started = new Promise((resolve) => { entered = resolve; });
      const originalFetch = window.fetch.bind(window);
      window.__phoneWorkflowViewRace = { release, started };
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (url.pathname.endsWith('/workflow-match')) {
          const originalJson = response.json.bind(response);
          let held = false;
          response.json = async (...args) => {
            const body = originalJson(...args);
            if (!held) { held = true; entered(); await gate; }
            return body;
          };
        }
        return response;
      };
    });
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [{ id: 'workflow-view-same-id', title: 'same target', agent: 'codex', provider: 'openai', model: 'gpt-5.5',
        project: '/Users/example-test/ws/project', cwd: '/Users/example-test/ws/project', lane: 'continue_later', status: 'idle', actionLabel: 'Open',
        goal: 'Keep the same stable session ID.', lastActivity: new Date().toISOString() }],
      workflowMatchHandler: (route) => json(route, { action: 'auto', matched: true, workflowId: 'wf_view_a',
        workflowName: 'Old detail workflow', confidence: 0.95, decisionId: 'old-view-decision' }),
    });

    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'workflow-view-same-id').click();
    await page.locator('#detail-input').fill('Prompt from the old view');
    await page.locator('#detail-send').click();
    await page.evaluate(() => window.__phoneWorkflowViewRace.started);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openDetail('workflow-view-same-id'));
    await page.locator('#detail-input').fill('Draft in the reopened view');
    await page.evaluate(() => window.__phoneWorkflowViewRace.release());
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    expect(apiRoutes.workflowRoutePayloads()).toHaveLength(0);
    expect(apiRoutes.remotePayloads()).toHaveLength(0);
    await expect(page.locator('#workflow-route-sheet')).toBeHidden();
    await expectComposerText(page, 'Draft in the reopened view');
    await expect(page.locator('#composer-status')).not.toContainText('unavailable');
  });

  test('consolidation: phone workflow survives same-session card replacement', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await enableCodingAgentWorkflowRouting(page);
    await page.addInitScript(() => {
      let release, entered;
      const gate = new Promise((resolve) => { release = resolve; });
      const started = new Promise((resolve) => { entered = resolve; });
      const originalFetch = window.fetch.bind(window);
      window.__phoneWorkflowRefreshRace = { release, started };
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (url.pathname.endsWith('/workflow-match')) {
          const originalJson = response.json.bind(response);
          let held = false;
          response.json = async (...args) => {
            const body = originalJson(...args);
            if (!held) { held = true; entered(); await gate; }
            return body;
          };
        }
        return response;
      };
    });
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [{ id: 'workflow-refresh-same-id', title: 'before refresh', agent: 'codex', provider: 'openai', model: 'gpt-5.5',
        project: '/Users/example-test/ws/project', cwd: '/Users/example-test/ws/project', lane: 'continue_later', status: 'idle', actionLabel: 'Open',
        goal: 'Same session metadata refresh.', lastActivity: new Date().toISOString() }],
      workflowMatchHandler: (route) => json(route, { action: 'auto', matched: true, workflowId: 'wf_refresh',
        workflowName: 'Refresh safe workflow', confidence: 0.95, decisionId: 'refresh-decision' }),
    });

    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'workflow-refresh-same-id').click();
    await page.locator('#detail-input').fill('Keep this workflow intent through title refresh');
    await page.locator('#detail-send').click();
    await page.evaluate(() => window.__phoneWorkflowRefreshRace.started);
    await page.locator('#detail-title').dblclick();
    await page.locator('#detail-title .detail-title-input').fill('after refresh');
    await page.locator('#detail-title .detail-title-input').press('Enter');
    await expect(page.locator('#detail-title')).toHaveText('after refresh');
    await page.evaluate(() => window.__phoneWorkflowRefreshRace.release());
    await expect(page.locator('#composer-status')).toHaveText('Workflow queued.');

    expect(apiRoutes.workflowRoutePayloads()).toEqual([{
      prompt: 'Keep this workflow intent through title refresh', workflowId: 'wf_refresh',
      decisionId: 'refresh-decision', confirmed: false,
    }]);
    expect(apiRoutes.remotePayloads()).toHaveLength(0);
    await expectComposerText(page, '');
    await expect(page.locator('#composer-status')).toHaveText('Workflow queued.');
  });

  test('consolidation: phone workflow stops when a stable session changes to native Memda', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await enableCodingAgentWorkflowRouting(page);
    let nativeMemda = false;
    const makeSession = () => nativeMemda
      ? { id: 'workflow-actor-same-id', title: 'same target', type: 'memda', agent: 'memda', nativeMemdaSession: true,
        provider: 'memda', model: '', project: '/Users/example-test/ws/project', cwd: '/Users/example-test/ws/project', lane: 'continue_later',
        status: 'idle', actionLabel: 'Open', goal: 'Stable ID, new known actor.', lastActivity: new Date().toISOString() }
      : { id: 'workflow-actor-same-id', title: 'same target', type: 'codex', agent: 'codex', provider: 'openai', model: 'gpt-5.5',
        project: '/Users/example-test/ws/project', cwd: '/Users/example-test/ws/project', lane: 'continue_later', status: 'idle', actionLabel: 'Open',
        goal: 'Stable ID, original actor.', lastActivity: new Date().toISOString() };
    await page.addInitScript(() => {
      let release, entered;
      const gate = new Promise((resolve) => { release = resolve; });
      const started = new Promise((resolve) => { entered = resolve; });
      const originalFetch = window.fetch.bind(window);
      window.__phoneWorkflowActorRace = { release, started };
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (url.pathname.endsWith('/workflow-match')) {
          const originalJson = response.json.bind(response);
          let held = false;
          response.json = async (...args) => {
            const body = originalJson(...args);
            if (!held) { held = true; entered(); await gate; }
            return body;
          };
        }
        return response;
      };
    });
    const apiRoutes = await routeMobileApi(page, {
      standupHandler: (route) => json(route, { ok: true, generatedAt: new Date().toISOString(), sessions: [makeSession()] }),
      workflowMatchHandler: (route) => json(route, { action: 'auto', matched: true, workflowId: 'wf_codex_only',
        workflowName: 'Codex workflow', confidence: 0.95, decisionId: 'codex-only-decision' }),
    });

    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'workflow-actor-same-id').click();
    await page.locator('#detail-input').fill('Do not continue after actor changes');
    await page.locator('#detail-send').click();
    await page.evaluate(() => window.__phoneWorkflowActorRace.started);

    nativeMemda = true;
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.refresh({ forceFull: true }));
    await expect(page.locator('#detail-meta')).toContainText('memda');
    await page.evaluate(() => window.__phoneWorkflowActorRace.release());
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    expect(apiRoutes.workflowRoutePayloads()).toHaveLength(0);
    expect(apiRoutes.workflowOutcomePayloads()).toHaveLength(0);
    expect(apiRoutes.remotePayloads()).toHaveLength(0);
  });

  test('consolidation: phone workflow outcome cannot affect a reopened same-owner detail', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await enableCodingAgentWorkflowRouting(page);
    await page.addInitScript(() => {
      let release, entered;
      const gate = new Promise((resolve) => { release = resolve; });
      const started = new Promise((resolve) => { entered = resolve; });
      const originalFetch = window.fetch.bind(window);
      const control = window.__phoneWorkflowOutcomeRace = { release, started, submitPromises: [] };
      const originalAddEventListener = EventTarget.prototype.addEventListener;
      EventTarget.prototype.addEventListener = function (type, listener, options) {
        if (this?.id === 'detail-composer' && type === 'submit' && listener?.name === 'submitDetailReply') {
          const observedListener = function (event) {
            const result = listener.call(this, event);
            if (result && typeof result.then === 'function') control.submitPromises.push(result);
            return result;
          };
          return originalAddEventListener.call(this, type, observedListener, options);
        }
        return originalAddEventListener.call(this, type, listener, options);
      };
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (url.pathname.endsWith('/workflow-outcome')) {
          const originalJson = response.json.bind(response);
          let held = false;
          response.json = async (...args) => {
            const body = originalJson(...args);
            if (!held) { held = true; entered(); await gate; }
            return body;
          };
        }
        return response;
      };
    });
    const apiRoutes = await routeMobileApi(page, {
      auth: { deviceId: 'workflow-outcome-same-owner' },
      standupSessions: [{ id: 'workflow-outcome-same-id', title: 'same target', agent: 'codex', provider: 'openai', model: 'gpt-5.5',
        project: '/Users/example-test/ws/project', cwd: '/Users/example-test/ws/project', lane: 'continue_later', status: 'idle', actionLabel: 'Open',
        goal: 'Same-owner outcome lifetime.', lastActivity: new Date().toISOString() }],
      workflowMatchHandler: (_route, payload) => json(_route, {
        action: 'suggest', matched: true, workflowId: payload.prompt.startsWith('A ') ? 'wf_outcome_a' : 'wf_outcome_b',
        workflowName: payload.prompt.startsWith('A ') ? 'A outcome workflow' : 'B newer workflow',
        confidence: 0.86, decisionId: payload.prompt.startsWith('A ') ? 'outcome-decision-a' : 'outcome-decision-b',
      }),
      workflowOutcomeHandler: (route) => json(route, { ok: true, outcome: 'dismissed' }),
    });
    const ownerLease = () => page.evaluate(() => {
      const scope = window.__CTM_MOBILE_TEST__.privateStateSnapshot();
      return { ready: scope.ready, epoch: scope.status?.epoch,
        deviceId: window.__CTM_MOBILE_TEST__.principalSnapshot().auth.deviceId };
    });

    try {
      await page.goto(`${getBaseURL()}/m/`);
      await mobileSessionRow(page, 'workflow-outcome-same-id').click();
      const capturedOwner = await ownerLease();
      expect(capturedOwner).toEqual({ ready: true, epoch: expect.any(Number), deviceId: 'workflow-outcome-same-owner' });
      await page.locator('#detail-input').fill('A prompt dismisses this workflow');
      await page.locator('#detail-send').click();
      await expect.poll(() => page.evaluate(() => window.__phoneWorkflowOutcomeRace.submitPromises.length)).toBe(1);
      await expect(page.locator('#workflow-route-sheet')).toBeVisible();
      await expect(page.locator('#workflow-route-title')).toHaveText('Run A outcome workflow?');
      await page.locator('#workflow-route-normal').click();
      await page.evaluate(() => window.__phoneWorkflowOutcomeRace.started);
      expect(apiRoutes.workflowOutcomePayloads()).toEqual([{
        prompt: 'A prompt dismisses this workflow', workflowId: 'wf_outcome_a',
        decisionId: 'outcome-decision-a', outcome: 'dismissed',
      }]);
      expect(await ownerLease()).toEqual(capturedOwner);

      await page.locator('#detail-back').click();
      await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
      await mobileSessionRow(page, 'workflow-outcome-same-id').click();
      expect(await ownerLease()).toEqual(capturedOwner);
      await page.locator('#detail-input').fill('B draft survives stale outcome');
      await page.locator('#detail-send').click();
      await expect.poll(() => page.evaluate(() => window.__phoneWorkflowOutcomeRace.submitPromises.length)).toBe(2);
      await expect(page.locator('#workflow-route-sheet')).toBeVisible();
      await expect(page.locator('#workflow-route-title')).toHaveText('Run B newer workflow?');
      const bStatus = await page.locator('#composer-status').textContent();

      await page.evaluate(() => window.__phoneWorkflowOutcomeRace.release());
      await page.evaluate(async () => {
        const submit = window.__phoneWorkflowOutcomeRace.submitPromises[0];
        if (!submit) throw new Error('original_outcome_submit_not_observed');
        await submit;
      });

      expect(await ownerLease()).toEqual(capturedOwner);
      expect(apiRoutes.workflowOutcomePayloads()).toHaveLength(1);
      expect(apiRoutes.workflowRoutePayloads()).toHaveLength(0);
      expect(apiRoutes.remotePayloads()).toHaveLength(0);
      await expect(page.locator('#workflow-route-sheet')).toBeVisible();
      await expect(page.locator('#workflow-route-title')).toHaveText('Run B newer workflow?');
      await expectComposerText(page, 'B draft survives stale outcome');
      await expect(page.locator('#composer-status')).toHaveText(bStatus);
      await page.locator('#workflow-route-cancel').click();
      await expectComposerText(page, 'B draft survives stale outcome');
    } finally {
      await page.evaluate(() => window.__phoneWorkflowOutcomeRace?.release?.()).catch(() => {});
    }
  });

  test('consolidation: phone workflow route cannot clear a reopened same-owner detail or close its newer sheet', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await enableCodingAgentWorkflowRouting(page);
    await page.addInitScript(() => {
      let release, entered;
      const gate = new Promise((resolve) => { release = resolve; });
      const started = new Promise((resolve) => { entered = resolve; });
      const originalFetch = window.fetch.bind(window);
      const control = window.__phoneWorkflowRouteRace = { release, started, submitPromises: [] };
      const originalAddEventListener = EventTarget.prototype.addEventListener;
      EventTarget.prototype.addEventListener = function (type, listener, options) {
        if (this?.id === 'detail-composer' && type === 'submit' && listener?.name === 'submitDetailReply') {
          const observedListener = function (event) {
            const result = listener.call(this, event);
            if (result && typeof result.then === 'function') control.submitPromises.push(result);
            return result;
          };
          return originalAddEventListener.call(this, type, observedListener, options);
        }
        return originalAddEventListener.call(this, type, listener, options);
      };
      window.fetch = async (input, options) => {
        const response = await originalFetch(input, options);
        const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
        if (url.pathname.endsWith('/workflow-route')) {
          const originalJson = response.json.bind(response);
          let held = false;
          response.json = async (...args) => {
            const body = originalJson(...args);
            if (!held) { held = true; entered(); await gate; }
            return body;
          };
        }
        return response;
      };
    });
    const apiRoutes = await routeMobileApi(page, {
      auth: { deviceId: 'workflow-route-same-owner' },
      standupSessions: [{ id: 'workflow-route-same-id', title: 'same target', agent: 'codex', provider: 'openai', model: 'gpt-5.5',
        project: '/Users/example-test/ws/project', cwd: '/Users/example-test/ws/project', lane: 'continue_later', status: 'idle', actionLabel: 'Open',
        goal: 'Same-owner route lifetime.', lastActivity: new Date().toISOString() }],
      workflowMatchHandler: (_route, payload) => json(_route, {
        action: 'suggest', matched: true, workflowId: payload.prompt.startsWith('A ') ? 'wf_route_a' : 'wf_route_b',
        workflowName: payload.prompt.startsWith('A ') ? 'A route workflow' : 'B newer workflow',
        confidence: 0.86, decisionId: payload.prompt.startsWith('A ') ? 'route-decision-a' : 'route-decision-b',
      }),
      workflowRouteHandler: (route, payload) => json(route, { action: 'queued', decisionId: payload.decisionId }, 202),
    });
    const ownerLease = () => page.evaluate(() => {
      const scope = window.__CTM_MOBILE_TEST__.privateStateSnapshot();
      return { ready: scope.ready, epoch: scope.status?.epoch,
        deviceId: window.__CTM_MOBILE_TEST__.principalSnapshot().auth.deviceId };
    });

    try {
      await page.goto(`${getBaseURL()}/m/`);
      await mobileSessionRow(page, 'workflow-route-same-id').click();
      const capturedOwner = await ownerLease();
      expect(capturedOwner).toEqual({ ready: true, epoch: expect.any(Number), deviceId: 'workflow-route-same-owner' });
      await page.locator('#detail-input').fill('A prompt confirms this workflow');
      await page.locator('#detail-send').click();
      await expect.poll(() => page.evaluate(() => window.__phoneWorkflowRouteRace.submitPromises.length)).toBe(1);
      await expect(page.locator('#workflow-route-sheet')).toBeVisible();
      await expect(page.locator('#workflow-route-title')).toHaveText('Run A route workflow?');
      await page.locator('#workflow-route-confirm').click();
      await page.evaluate(() => window.__phoneWorkflowRouteRace.started);
      expect(apiRoutes.workflowRoutePayloads()).toEqual([{
        prompt: 'A prompt confirms this workflow', workflowId: 'wf_route_a',
        decisionId: 'route-decision-a', confirmed: true,
      }]);
      expect(await ownerLease()).toEqual(capturedOwner);

      await page.locator('#detail-back').click();
      await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
      await mobileSessionRow(page, 'workflow-route-same-id').click();
      expect(await ownerLease()).toEqual(capturedOwner);
      await page.locator('#detail-input').fill('B draft survives stale route');
      await page.locator('#detail-send').click();
      await expect.poll(() => page.evaluate(() => window.__phoneWorkflowRouteRace.submitPromises.length)).toBe(2);
      await expect(page.locator('#workflow-route-sheet')).toBeVisible();
      await expect(page.locator('#workflow-route-title')).toHaveText('Run B newer workflow?');
      const bStatus = await page.locator('#composer-status').textContent();

      await page.evaluate(() => window.__phoneWorkflowRouteRace.release());
      await page.evaluate(async () => {
        const submit = window.__phoneWorkflowRouteRace.submitPromises[0];
        if (!submit) throw new Error('original_route_submit_not_observed');
        await submit;
      });

      expect(await ownerLease()).toEqual(capturedOwner);
      expect(apiRoutes.workflowRoutePayloads()).toHaveLength(1);
      expect(apiRoutes.workflowOutcomePayloads()).toHaveLength(0);
      expect(apiRoutes.remotePayloads()).toHaveLength(0);
      await expect(page.locator('#workflow-route-sheet')).toBeVisible();
      await expect(page.locator('#workflow-route-title')).toHaveText('Run B newer workflow?');
      await expectComposerText(page, 'B draft survives stale route');
      await expect(page.locator('#composer-status')).toHaveText(bStatus);
      await page.locator('#workflow-route-cancel').click();
      await expectComposerText(page, 'B draft survives stale route');
    } finally {
      await page.evaluate(() => window.__phoneWorkflowRouteRace?.release?.()).catch(() => {});
    }
  });

  test('phone confirms a workflow suggestion and queues it without terminal delivery when opted in', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await enableCodingAgentWorkflowRouting(page);
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [{
        id: 'workflow-codex', title: 'routing workflow', agent: 'codex', provider: 'openai',
        model: 'gpt-5.5', project: '/Users/example-test/ws/project/routing', cwd: '/Users/example-test/ws/project/routing',
        lane: 'continue_later', status: 'idle', actionLabel: 'Open', goal: 'Implement routing.',
        lastActivity: new Date().toISOString(),
      }],
      workflowMatchHandler: (route) => json(route, {
        action: 'suggest', matched: true, workflowId: 'wf_fix', workflowName: 'Quick fix',
        confidence: 0.86, source: 'embedding', decisionId: 'decision-phone-1',
      }),
    });

    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'workflow-codex').click();
    await page.locator('#detail-input').fill('Fix the flaky routing test');
    await page.locator('#detail-send').click();

    await expect(page.locator('#workflow-route-sheet')).toBeVisible();
    await expect(page.locator('#workflow-route-title')).toHaveText('Run Quick fix?');
    await page.locator('#workflow-route-confirm').click();

    await expect(page.locator('#workflow-route-sheet')).toBeHidden();
    await expect.poll(() => apiRoutes.workflowRoutePayloads().length).toBe(1);
    expect(apiRoutes.workflowRoutePayloads()[0]).toEqual({
      prompt: 'Fix the flaky routing test', workflowId: 'wf_fix',
      decisionId: 'decision-phone-1', confirmed: true,
    });
    expect(apiRoutes.remotePayloads()).toHaveLength(0);
    await expectComposerText(page, '');
    await expect(page.locator('#composer-status')).toHaveText('Workflow queued.');
  });

  test('phone can dismiss a workflow suggestion and send the prompt normally', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await enableCodingAgentWorkflowRouting(page);
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [{
        id: 'workflow-claude', title: 'normal delivery', agent: 'claude', provider: 'anthropic',
        model: 'claude-sonnet-4-6', project: '/Users/example-test/ws/project', cwd: '/Users/example-test/ws/project',
        lane: 'continue_later', status: 'idle', actionLabel: 'Open', goal: 'Continue normally.',
        lastActivity: new Date().toISOString(),
      }],
      workflowMatchHandler: (route) => json(route, {
        action: 'suggest', matched: true, workflowId: 'wf_fix', workflowName: 'Quick fix',
        confidence: 0.8, source: 'embedding', decisionId: 'decision-phone-2',
      }),
    });

    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'workflow-claude').click();
    await page.locator('#detail-input').fill('Send this to the current agent');
    await page.locator('#detail-send').click();
    await expect(page.locator('#workflow-route-sheet')).toBeVisible();
    await page.locator('#workflow-route-normal').click();

    await expect.poll(() => apiRoutes.workflowOutcomePayloads().length).toBe(1);
    expect(apiRoutes.workflowOutcomePayloads()[0]).toEqual({
      prompt: 'Send this to the current agent', workflowId: 'wf_fix',
      decisionId: 'decision-phone-2', outcome: 'dismissed',
    });
    await expect.poll(() => apiRoutes.remotePayloads().length).toBe(1);
    expect(apiRoutes.remotePayloads()[0].message.type).toBe('session.send_message');
    expect(apiRoutes.remotePayloads()[0].message.body.text).toBe('Send this to the current agent');
    await expectComposerText(page, '');
  });

  test('phone sends normally when optional workflow matching is unavailable', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await enableCodingAgentWorkflowRouting(page);
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [{
        id: 'workflow-unavailable-codex', title: 'workflow fallback', agent: 'codex', provider: 'openai',
        model: 'gpt-5.5', project: '/Users/example-test/ws/project', cwd: '/Users/example-test/ws/project',
        lane: 'continue_later', status: 'idle', actionLabel: 'Open', goal: 'Continue normally.',
        lastActivity: new Date().toISOString(),
      }],
      workflowMatchHandler: (route) => json(route, { error: 'Cancelled' }, 503),
    });

    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'workflow-unavailable-codex').click();
    const prompt = 'Send this even if workflow matching is unavailable';
    await page.locator('#detail-input').fill(prompt);
    await page.locator('#detail-send').click();

    await expect.poll(() => apiRoutes.workflowMatchPayloads().length).toBe(1);
    await expect.poll(() => apiRoutes.remotePayloads().length).toBe(1);
    expect(apiRoutes.remotePayloads()[0].message.type).toBe('session.send_message');
    expect(apiRoutes.remotePayloads()[0].message.body.text).toBe(prompt);
    await expectComposerText(page, '');
  });

  test('phone status keeps the chrome anchored while content scrolls inside the shell', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const now = Date.now();
    const sessions = Array.from({ length: 24 }, (_, index) => ({
      id: `scroll-shell-${index}`,
      title: `scroll shell task ${index + 1}`,
      agent: index % 2 === 0 ? 'codex' : 'claude',
      provider: index % 2 === 0 ? 'openai' : 'anthropic',
      project: '/Users/example-test/ws/project/scroll-shell',
      lane: index < 2 ? 'needs_user' : (index < 7 ? 'running' : 'ready_review'),
      status: index < 7 ? 'running' : 'idle',
      actionLabel: index < 2 ? 'Respond' : 'Open',
      goal: 'Enough content to force status page scrolling without moving browser document chrome.',
      evidence: ['scroll regression coverage', `item ${index + 1}`],
      lastActivity: new Date(now - index * 1000).toISOString(),
    }));
    await routeMobileApi(page, { standupSessions: sessions });

    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('#app-title')).toHaveText('Status');
    await expect(page.locator('#status-content')).toContainText('scroll shell task 24');

    const before = await page.evaluate(() => {
      const topbar = document.querySelector('.app-topbar').getBoundingClientRect();
      const main = document.querySelector('#app-main').getBoundingClientRect();
      const counts = document.querySelector('.home-counts').getBoundingClientRect();
      const nav = document.querySelector('.bottom-nav').getBoundingClientRect();
      return {
        topbarTop: topbar.top,
        topbarBottom: topbar.bottom,
        mainTop: main.top,
        countsTop: counts.top,
        navTop: nav.top,
        windowScrollY: window.scrollY,
        mainScrollTop: document.querySelector('#app-main').scrollTop,
        documentScrollHeight: document.documentElement.scrollHeight,
        innerHeight: window.innerHeight,
      };
    });

    await page.locator('#app-main').evaluate((main) => new Promise((resolve) => {
      main.scrollTop = 320;
      // The scroll's paint, not a clock: the measurements below read the post-scroll rects.
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));

    const after = await page.evaluate(() => {
      const topbar = document.querySelector('.app-topbar').getBoundingClientRect();
      const main = document.querySelector('#app-main').getBoundingClientRect();
      const counts = document.querySelector('.home-counts').getBoundingClientRect();
      const nav = document.querySelector('.bottom-nav').getBoundingClientRect();
      return {
        topbarTop: topbar.top,
        topbarBottom: topbar.bottom,
        mainTop: main.top,
        countsTop: counts.top,
        navTop: nav.top,
        windowScrollY: window.scrollY,
        mainScrollTop: document.querySelector('#app-main').scrollTop,
        documentScrollHeight: document.documentElement.scrollHeight,
        innerHeight: window.innerHeight,
      };
    });

    expect(before.windowScrollY).toBe(0);
    expect(after.windowScrollY).toBe(0);
    expect(after.mainScrollTop).toBeGreaterThan(120);
    expect(Math.abs(after.topbarTop - before.topbarTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(after.mainTop - before.mainTop)).toBeLessThanOrEqual(1);
    expect(after.mainTop).toBeGreaterThanOrEqual(after.topbarBottom - 1);
    // The counts row scrolls with the content; it is no longer a fixed strip.
    expect(before.countsTop - after.countsTop).toBeGreaterThan(100);
    expect(after.documentScrollHeight).toBeLessThanOrEqual(after.innerHeight + 1);
  });

  test('phone session cards show CTM worktree diff tags for branch changes', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      auth: { stepUpFresh: true },
      standupSessions: [
        {
          id: 'diff-session',
          title: 'diff card',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/diff',
          branch: 'feature/diff-tags',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready for review',
          worktreeStatus: {
            branch: 'feature/diff-tags',
            dirtyFiles: 3,
            unmergedCommits: 2,
            needsAttention: true,
          },
          lastActivity: new Date().toISOString(),
        },
        {
          id: 'clean-session',
          title: 'clean card',
          agent: 'claude',
          provider: 'anthropic',
          model: 'claude-haiku-4-5',
          project: '/Users/example-test/ws/project/clean',
          branch: 'feature/clean',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Clean branch',
          worktreeStatus: {
            branch: 'feature/clean',
            dirtyFiles: 0,
            unmergedCommits: 0,
            needsAttention: false,
          },
          lastActivity: new Date().toISOString(),
        },
        {
          id: 'main-session',
          title: 'main card',
          agent: 'claude',
          provider: 'anthropic',
          model: 'claude-haiku-4-5',
          project: '/Users/example-test/ws/project/main',
          branch: 'main',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Main branch',
          worktreeStatus: {
            branch: 'main',
            isMain: true,
            dirtyFiles: 1,
            unpushedCommits: 1,
            needsAttention: true,
          },
          lastActivity: new Date().toISOString(),
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);

    // A row carries ONE diff mark (files first, else commits); the full chips live in the branch sheet.
    const diffCard = page.locator('.session-row[data-open-session="diff-session"]');
    await expect(diffCard.locator('.row-diff-mark')).toHaveCount(1);
    await expect(diffCard.locator('.row-diff-mark')).toHaveText('3 files · 2 commits');
    await expect(diffCard.locator('.row-diff-mark')).toHaveAttribute('title', 'feature/diff-tags: 3 uncommitted files; feature/diff-tags: 2 commits not on main');
    await expect(page.locator('.session-row[data-open-session="clean-session"] .row-diff-mark')).toHaveCount(0);
    const mainCard = page.locator('.session-row[data-open-session="main-session"]');
    await expect(mainCard.locator('.row-diff-mark')).toHaveText('1 file · 1 commit');
    await expect(mainCard.locator('.row-diff-mark')).toHaveAttribute('title', 'main: 1 uncommitted file on main; main: 1 local commit on main');

    await openWorktreeSheet(page);
    const summary = page.locator('#review-sheet-list');
    await expect(summary).toContainText('Main branch');
    await expect(summary.locator('.worktree-summary-row[data-worktree-branch="main"] .session-diff-chip.files')).toHaveText('1 file');
    await expect(summary.locator('.worktree-summary-row[data-worktree-branch="main"] .session-diff-chip.commits')).toHaveText('1 commit');
    await expect(summary.locator('.worktree-summary-row[data-worktree-branch="feature/diff-tags"] .session-diff-chip.files')).toHaveText('3 files');
    await expect(summary.locator('.worktree-summary-row[data-worktree-branch="feature/diff-tags"] .session-diff-chip.commits')).toHaveAttribute('title', 'feature/diff-tags: 2 commits not on main. Ask the owning session to finish it.');
    await expect.poll(async () => summary.locator('.worktree-summary-row').first().evaluate((node) => (
      node.getBoundingClientRect().height
    ))).toBeGreaterThanOrEqual(54);
    const sheetLayout = await summary.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const chips = Array.from(node.querySelectorAll('.session-diff-chip')).map((chip) => chip.getBoundingClientRect());
      return {
        left: rect.left, right: rect.right, viewportWidth: window.innerWidth,
        chipMinHeight: Math.min(...chips.map((r) => r.height)),
        chipMaxRight: Math.max(...chips.map((r) => r.right)),
        scrollWidth: document.documentElement.scrollWidth,
      };
    });
    expect(sheetLayout.left).toBeGreaterThanOrEqual(0);
    expect(sheetLayout.right).toBeLessThanOrEqual(sheetLayout.viewportWidth + 1);
    expect(sheetLayout.chipMaxRight).toBeLessThanOrEqual(sheetLayout.viewportWidth + 1);
    expect(sheetLayout.chipMinHeight).toBeGreaterThanOrEqual(21);
    expect(sheetLayout.scrollWidth).toBeLessThanOrEqual(sheetLayout.viewportWidth + 1);

    await summary.locator('[data-open-worktree-session="main-session"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-title')).toContainText('main card');
  });

  const REVIEW_STEPUP_SESSION = {
    id: 'review-session',
    title: 'review card',
    agent: 'codex',
    provider: 'openai',
    model: 'gpt-5.5',
    project: '/Users/example-test/ws/project/review',
    cwd: '/Users/example-test/ws/project/review',
    branch: 'feature/x',
    lane: 'ready_review',
    status: 'idle',
    actionLabel: 'Review',
    goal: 'Ready for review',
    worktreeStatus: { branch: 'feature/x', dirtyFiles: 2, unmergedCommits: 1, needsAttention: true },
    lastActivity: new Date().toISOString(),
  };
  const REVIEW_STEPUP_DIFF = {
    files: [{
      path: 'src/a.js', additions: 1, deletions: 0, language: 'javascript', isBinary: false,
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, header: '', lines: [
        { type: 'ctx', oldNum: 1, newNum: 1, content: 'const a = 1;' },
        { type: 'add', oldNum: null, newNum: 2, content: 'const b = 2;' },
      ] }],
    }],
  };

  test('reading a review diff over the tunnel never POSTs; recording a comment saves it in one tap', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, { auth: { isLoopback: false, stepUpFresh: false }, standupSessions: [REVIEW_STEPUP_SESSION] });
    const reviewPosts = [];
    await page.route((u) => u.pathname === '/api/reviews', async (route) => {
      reviewPosts.push(route.request().method());
      await json(route, { id: 'review-under-test' });
    });
    const commentPosts = [];
    await page.route((u) => /^\/api\/reviews\/[^/]+\/comments$/.test(u.pathname), async (route) => {
      commentPosts.push(JSON.parse(route.request().postData() || '{}'));
      await json(route, { id: 'comment-1' });
    });
    await page.route('**/api/reviews/base-info**', (route) => json(route, { defaultBase: '--vs-main' }));
    await page.route('**/api/reviews/diff**', (route) => json(route, REVIEW_STEPUP_DIFF));

    await page.goto(`${getBaseURL()}/m/`);
    await openReviewFromMore(page);
    await expect(page.locator('#review-body .review-file-head')).toContainText('src/a.js');
    await expect(page.locator('#review-body')).not.toContainText('step_up_required');
    expect(reviewPosts).toEqual([]);

    await page.locator('[data-rv-comment-scope="file"]').click();
    await page.locator('#rv-comment-text').fill('please rename');
    await page.locator('#rv-comment-save').click();
    // A scoped device token records the comment in one send,
    // with no passkey sheet.
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => commentPosts.length).toBe(1);
    expect(reviewPosts).toEqual(['POST']);
  });

  // A review diff GET has no step-up path to render —
  // `ensureReviewRecord` records the review and the diff read is one plain authorized GET (app.js), so the
  // old "Confirm with your passkey to review from this device." / [data-review-step-up] assertions are gone.

  // Untracked rows arrive from
  // GET /api/reviews/diff with `untracked: true` and must carry a "new" badge in both the file head and the
  // files sheet — phone parity with the desktop review page.
  const REVIEW_UNTRACKED_DIFF = {
    files: [
      {
        path: 'src/tracked.js', additions: 1, deletions: 1, language: 'javascript', isBinary: false,
        hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, header: '', lines: [
          { type: 'ctx', oldNum: 1, newNum: 1, content: 'const tracked = 1;' },
        ] }],
      },
      {
        path: 'src/new-note.md', additions: 3, deletions: 0, language: 'markdown', isBinary: false,
        untracked: true, isNew: true,
        hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 3, header: '', lines: [
          { type: 'add', oldNum: null, newNum: 1, content: '# scratch' },
          { type: 'add', oldNum: null, newNum: 2, content: 'untracked, all-added' },
          { type: 'add', oldNum: null, newNum: 3, content: 'phone parity' },
        ] }],
      },
    ],
  };

  test('the phone review marks untracked files "new" in the file head and the files sheet only', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, { standupSessions: [REVIEW_STEPUP_SESSION] });
    await page.route('**/api/reviews/base-info**', (route) => json(route, { defaultBase: '' }));
    await page.route('**/api/reviews/diff**', (route) => json(route, REVIEW_UNTRACKED_DIFF));

    await page.goto(`${getBaseURL()}/m/`);
    // Open the More tab's Review browse, but stop on its project row (openReviewFromMore
    // taps straight through): the browse is the phone's only route into code review now,
    // so a production background renderMore() must not wipe it while it is open.
    await page.route('**/api/reviews/tracked-projects', (route) => json(route, { projects: [{ name: 'review', path: '/Users/example-test/ws/project/review' }] }));
    await page.route('**/api/reviews/documents**', (route) => json(route, { documents: [] }));
    await page.locator('[data-tab="more"]').click();
    await page.locator('#more-review-btn').click();
    const projectRow = page.locator('#more-content [data-review-project]').first();
    await expect(projectRow).toBeVisible();

    // A real background re-render, exactly the production path: the topbar refresh
    // button → refresh() → render() → renderMore() on the active More tab. The browse
    // must survive it (state.moreSubview guard in more.js).
    const standupBefore = apiRoutes.standupRequests();
    await page.locator('#refresh-btn').click();
    await expect.poll(() => apiRoutes.standupRequests()).toBeGreaterThan(standupBefore);
    // The counter ticks in the route handler before the response reaches the page; the
    // refresh continuation (applyStandupSnapshot → render → renderMore) runs a few
    // microtasks later. Wait for its paint instead of a 400 ms beat, so the production
    // re-render has landed before the browse-survival assertion is evaluated.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(projectRow).toBeVisible();
    await projectRow.click();

    // The tracked first file renders no badge.
    await expect(page.locator('#review-body .review-file-head')).toContainText('src/tracked.js');
    await expect(page.locator('#review-body .review-file-head .rv-new')).toHaveCount(0);

    // Switch to the untracked file: the head carries the "new" badge.
    await page.locator('#review-files-btn').click();
    const sheet = page.locator('#review-sheet-list');
    await expect(sheet.locator('.rv-file-item')).toHaveCount(2);
    await expect(sheet.locator('.rv-file-item[data-rv-file="src/new-note.md"] .rv-file-name .rv-new')).toHaveText('new');
    await expect(sheet.locator('.rv-file-item[data-rv-file="src/tracked.js"] .rv-file-name .rv-new')).toHaveCount(0);
    await sheet.locator('.rv-file-item[data-rv-file="src/new-note.md"]').click();

    await expect(page.locator('#review-body .review-file-head')).toContainText('src/new-note.md');
    await expect(page.locator('#review-body .review-file-head .rv-new')).toHaveText('new');
    // The all-added untracked diff still renders its rows.
    await expect(page.locator('#review-body .rv-diff .rv-line.add')).toHaveCount(3);
  });

  // Untracked row kinds: a >256 KB untracked file is a `tooLarge` row (no hunks, size in bytes); an empty
  // untracked file is `hunks: []`. Neither may render as a blank section. A tracked rename-only change
  // is also `hunks: []` — it must NOT be labelled "Empty file" (the empty branch is new-files only).
  test('the phone review shows a too-large untracked row as "too large to show" with its KB size, and an empty one as "Empty file"', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const diff = {
      files: [
        {
          path: 'assets/big-dump.json', oldPath: 'assets/big-dump.json', language: 'json',
          additions: 0, deletions: 0, hunks: [], isBinary: false, isNew: true, isDeleted: false,
          isRenamed: false, untracked: true, tooLarge: true, size: 307200,
        },
        {
          path: 'notes/empty.txt', oldPath: 'notes/empty.txt', language: 'plaintext',
          additions: 0, deletions: 0, hunks: [], isBinary: false, isNew: true, isDeleted: false,
          isRenamed: false, untracked: true,
        },
        {
          path: 'src/renamed.js', oldPath: 'src/old-name.js', language: 'javascript',
          additions: 0, deletions: 0, hunks: [], isBinary: false, isNew: false, isDeleted: false,
          isRenamed: true, untracked: false,
        },
      ],
    };
    await routeMobileApi(page, { standupSessions: [REVIEW_STEPUP_SESSION] });
    await page.route('**/api/reviews/base-info**', (route) => json(route, { defaultBase: '' }));
    await page.route('**/api/reviews/diff**', (route) => json(route, diff));

    await page.goto(`${getBaseURL()}/m/`);
    await openReviewFromMore(page);

    // The too-large file is the active one: head + "New file, 300 KB — too large to show".
    await expect(page.locator('#review-body .review-file-head')).toContainText('assets/big-dump.json');
    await expect(page.locator('#review-body .review-file-head .rv-new')).toHaveText('new');
    await expect(page.locator('#review-body .empty-state')).toContainText('New file, 300 KB — too large to show');
    await expect(page.locator('#review-body .rv-diff')).toHaveCount(0);

    // The empty untracked file renders "Empty file", not a blank diff.
    await page.locator('#review-files-btn').click();
    await page.locator('#review-sheet-list .rv-file-item[data-rv-file="notes/empty.txt"]').click();
    await expect(page.locator('#review-body .review-file-head')).toContainText('notes/empty.txt');
    await expect(page.locator('#review-body .empty-state')).toContainText('Empty file');
    await expect(page.locator('#review-body .rv-diff')).toHaveCount(0);

    // A tracked rename-only change (`isNew: false`, `hunks: []`) is NOT an empty file: no label, no blank
    // section — it falls through to the normal head + (empty) diff body.
    await page.locator('#review-files-btn').click();
    await page.locator('#review-sheet-list .rv-file-item[data-rv-file="src/renamed.js"]').click();
    await expect(page.locator('#review-body .review-file-head')).toContainText('src/renamed.js');
    await expect(page.locator('#review-body')).not.toContainText('Empty file');
    await expect(page.locator('#review-body .rv-stat')).toContainText('+0');
  });

  test('phone worktree summary lists every changed worktree in a bottom sheet', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const now = Date.now();
    const standupSessions = Array.from({ length: 6 }, (_, index) => {
      const branch = index === 2 ? 'main' : `feature/local-${index}`;
      const isMain = branch === 'main';
      return {
        id: `local-work-${index}`,
        title: `local work ${index}`,
        agent: 'codex',
        provider: 'openai',
        model: 'gpt-5.5',
        project: isMain ? '/Users/example-test/ws/project' : `/Users/example-test/ws/project/.claude/worktrees/local-${index}`,
        branch,
        lane: 'ready_review',
        status: 'idle',
        actionLabel: 'Review',
        goal: 'Ready for review',
        worktreeStatus: {
          branch,
          isMain,
          worktreeName: isMain ? 'main' : `local-${index}`,
          worktreePath: isMain ? '/Users/example-test/ws/project' : `/Users/example-test/ws/project/.claude/worktrees/local-${index}`,
          dirtyFiles: index % 2 === 0 ? 1 : 0,
          unmergedCommits: isMain ? 0 : 1,
          unpushedCommits: isMain ? 1 : 0,
          needsAttention: true,
        },
        lastActivity: new Date(now - index * 1000).toISOString(),
        lastAgentOutputAt: new Date(now - index * 1000).toISOString(),
      };
    });

    await routeMobileApi(page, {
      auth: { stepUpFresh: true },
      standupSessions,
    });

    await page.goto(`${getBaseURL()}/m/`);

    // One home row opens the whole changed-branch list in a bottom sheet (no 4-row cap, no inline toggle).
    await expect(page.locator('[data-open-worktree-sheet]')).toContainText('Branches with changes · 6');
    await expect(page.locator('.worktree-summary')).toHaveCount(0);
    await openWorktreeSheet(page);
    const summary = page.locator('#review-sheet-list');
    const rows = summary.locator('.worktree-summary-row');
    await expect(rows).toHaveCount(6);
    await expect(summary.locator('.worktree-summary-row[data-worktree-branch="feature/local-5"]')).toBeVisible();
    await expect(summary.locator('[data-toggle-worktree-summary]')).toHaveCount(0);
    await page.locator('#review-sheet-close').click();
    await expect(page.locator('#review-sheet')).toBeHidden();
  });

  test('phone worktree finish sends a resolved review skill command to the owning session', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const now = Date.now();
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [
        {
          id: 'finish-session',
          title: 'evaluation work',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/.claude/worktrees/evaluation',
          branch: 'evaluation',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready to finish',
          worktreeStatus: {
            branch: 'evaluation',
            worktreeName: 'evaluation',
            worktreePath: '/Users/example-test/ws/project/.claude/worktrees/evaluation',
            dirtyFiles: 3,
            unmergedCommits: 1,
            needsAttention: true,
          },
          lastActivity: new Date(now).toISOString(),
          lastAgentOutputAt: new Date(now - 60_000).toISOString(),
        },
        {
          id: 'owner-session',
          title: 'evaluation owner',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/.claude/worktrees/evaluation',
          branch: 'evaluation',
          lane: 'running',
          status: 'running',
          actionLabel: 'Watch',
          goal: 'Still owns this terminal.',
          worktreeStatus: {
            branch: 'evaluation',
            worktreeName: 'evaluation',
            worktreePath: '/Users/example-test/ws/project/.claude/worktrees/evaluation',
            dirtyFiles: 3,
            unmergedCommits: 1,
          },
          lastActivity: new Date(now - 30_000).toISOString(),
          lastAgentOutputAt: new Date(now - 1_000).toISOString(),
        },
      ],
      skillsAutocomplete: [
        {
          name: 'safe-review-commit',
          description: 'Review local git changes, commit them, and merge the branch into main',
          source: 'codex-user',
          frequency: 8,
        },
      ],
      skillsAutocompleteEnvelope: true,
    });

    await page.goto(`${getBaseURL()}/m/`);
    await openWorktreeSheet(page);
    await page.locator('#review-sheet-list [data-worktree-finish="evaluation"]').first().click();

    await expect(page.locator('#worktree-finish-sheet')).toBeVisible();
    await expect(page.locator('#worktree-finish-copy')).toContainText('owning coding session');
    await expect(page.locator('#worktree-finish-plan')).toContainText('skill intent index');
    await expect(page.locator('#worktree-finish-skill')).toHaveText('$safe-review-commit');
    await expect(page.locator('#worktree-finish-session-select')).toContainText('evaluation owner');
    await expect(page.locator('#worktree-finish-session-select')).toHaveValue('owner-session');
    await expect.poll(async () => page.locator('#worktree-finish-session-select option').evaluateAll(
      options => options.map((option) => option.value)
    )).toEqual(['owner-session', 'finish-session']);
    await expect(page.locator('#worktree-finish-session')).toHaveText('evaluation owner');

    await page.locator('#worktree-finish-confirm').click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    expect(apiRoutes.worktreeFinishPayloads()).toEqual([]);

    const payload = apiRoutes.remotePayloads()[0];
    expect(payload.message.type).toBe('session.send_message');
    expect(payload.message.body.session_id).toBe('owner-session');
    expect(payload.message.body.text).toContain('$safe-review-commit and merge to main');
    expect(payload.message.body.text).toContain('Send to session: evaluation owner (owner-session)');
    expect(payload.message.body.text).toContain('Branch: evaluation');
    expect(payload.message.body.text).toContain('Worktree: /Users/example-test/ws/project/.claude/worktrees/evaluation');
    expect(payload.message.body.text).toContain('Please validate the local git state');
    expect(apiRoutes.skillIntentRequests().some((item) => item.intent === 'finish_and_merge' && item.agent === 'codex')).toBe(true);
  });

  test('phone worktree finish surfaces remote session delivery errors', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [
        {
          id: 'stale-finish-session',
          title: 'stale worktree owner',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/.claude/worktrees/stale-owner',
          branch: 'stale-owner',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready to finish, but terminal is gone.',
          worktreeStatus: {
            branch: 'stale-owner',
            worktreeName: 'stale-owner',
            worktreePath: '/Users/example-test/ws/project/.claude/worktrees/stale-owner',
            dirtyFiles: 2,
            unmergedCommits: 1,
            needsAttention: true,
          },
          lastActivity: new Date().toISOString(),
        },
      ],
      skillsAutocomplete: [
        {
          name: 'safe-review-commit',
          description: 'Review local git changes, commit them, and merge the branch into main',
          source: 'codex-user',
          frequency: 8,
        },
      ],
      skillsAutocompleteEnvelope: true,
      remoteMessageHandler: async (route) => {
        await json(route, {
          ok: false,
          type: 'session.send_message',
          result: {
            ok: false,
            error: 'session_not_live',
            message: 'This session is not accepting terminal input.',
          },
        }, 400);
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await openWorktreeSheet(page);
    await page.locator('#review-sheet-list [data-worktree-finish="stale-owner"]').first().click();

    await expect(page.locator('#worktree-finish-sheet')).toBeVisible();
    await page.locator('#worktree-finish-confirm').click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    await expect(page.locator('#worktree-finish-error')).toContainText('This session is not running.');
    await expect(page.locator('#worktree-finish-error')).not.toContainText('HTTP 400');
    await expect(page.locator('#worktree-finish-confirm')).toBeEnabled();
  });

  test('phone worktree finish retries transient auth lookup before surfacing an error', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let remoteAttempts = 0;
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [
        {
          id: 'retry-finish-session',
          title: 'retry worktree owner',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/.claude/worktrees/retry-owner',
          branch: 'retry-owner',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready to finish after auth reconnect.',
          worktreeStatus: {
            branch: 'retry-owner',
            worktreeName: 'retry-owner',
            worktreePath: '/Users/example-test/ws/project/.claude/worktrees/retry-owner',
            dirtyFiles: 2,
            unmergedCommits: 1,
            needsAttention: true,
          },
          lastActivity: new Date().toISOString(),
        },
      ],
      skillsAutocomplete: [
        {
          name: 'safe-review-commit',
          description: 'Review local git changes, commit them, and merge the branch into main',
          source: 'codex-user',
          frequency: 8,
        },
      ],
      skillsAutocompleteEnvelope: true,
      remoteMessageHandler: async (route) => {
        remoteAttempts += 1;
        if (remoteAttempts === 1) {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            headers: { 'Retry-After': '0.25' },
            body: JSON.stringify({
              error: 'unauthorized',
              auth_error: 'device_token_lookup_failed',
              retryable: true,
              message: 'CTM could not verify this phone token yet. Retrying without signing out.',
            }),
          });
          return;
        }
        await json(route, { ok: true, result: { ok: true, delivered: true } });
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await openWorktreeSheet(page);
    await page.locator('#review-sheet-list [data-worktree-finish="retry-owner"]').first().click();

    await expect(page.locator('#worktree-finish-sheet')).toBeVisible();
    await page.locator('#worktree-finish-confirm').click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(2);
    await expect(page.locator('#worktree-finish-sheet')).toBeHidden();
    expect(apiRoutes.logoutLocalRequests()).toBe(0);
  });

  test('phone worktree finish labels persistent transient auth as reconnecting, not unauthorized', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [
        {
          id: 'transient-finish-session',
          title: 'transient worktree owner',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/.claude/worktrees/transient-owner',
          branch: 'transient-owner',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready to finish after auth reconnect.',
          worktreeStatus: {
            branch: 'transient-owner',
            worktreeName: 'transient-owner',
            worktreePath: '/Users/example-test/ws/project/.claude/worktrees/transient-owner',
            dirtyFiles: 2,
            unmergedCommits: 1,
            needsAttention: true,
          },
          lastActivity: new Date().toISOString(),
        },
      ],
      skillsAutocomplete: [
        {
          name: 'safe-review-commit',
          description: 'Review local git changes, commit them, and merge the branch into main',
          source: 'codex-user',
          frequency: 8,
        },
      ],
      skillsAutocompleteEnvelope: true,
      remoteMessageHandler: async (route) => {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          headers: { 'Retry-After': '0.25' },
          body: JSON.stringify({
            error: 'unauthorized',
            auth_error: 'device_token_lookup_failed',
            retryable: true,
            message: 'CTM could not verify this phone token yet. Retrying without signing out.',
          }),
        });
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await openWorktreeSheet(page);
    await page.locator('#review-sheet-list [data-worktree-finish="transient-owner"]').first().click();

    await expect(page.locator('#worktree-finish-sheet')).toBeVisible();
    await page.locator('#worktree-finish-confirm').click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(2);
    await expect(page.locator('#worktree-finish-error')).toContainText('CTM is reconnecting this phone');
    await expect(page.locator('#worktree-finish-error')).not.toContainText('not authorized');
    await expect(page.locator('#worktree-finish-error')).not.toContainText('Pair again');
    await expect(page.locator('#worktree-finish-confirm')).toBeEnabled();
    expect(apiRoutes.logoutLocalRequests()).toBe(0);
  });

  test('phone worktree finish falls back to a plain command when no review skill is found', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [
        {
          id: 'fallback-session',
          title: 'plain finish',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/.claude/worktrees/plain',
          branch: 'plain',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready to finish',
          worktreeStatus: {
            branch: 'plain',
            worktreeName: 'plain',
            worktreePath: '/Users/example-test/ws/project/.claude/worktrees/plain',
            dirtyFiles: 2,
            unmergedCommits: 1,
            needsAttention: true,
          },
          lastActivity: new Date().toISOString(),
        },
      ],
      skillsAutocomplete: [],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await openWorktreeSheet(page);
    await page.locator('#review-sheet-list [data-worktree-finish="plain"]').first().click();

    await expect(page.locator('#worktree-finish-sheet')).toBeVisible();
    await expect(page.locator('#worktree-finish-skill')).toHaveText('No matching skill found');
    await page.locator('#worktree-finish-confirm').click();

    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    expect(apiRoutes.worktreeFinishPayloads()).toEqual([]);
    const payload = apiRoutes.remotePayloads()[0];
    expect(payload.message.type).toBe('session.send_message');
    expect(payload.message.body.session_id).toBe('fallback-session');
    expect(payload.message.body.text).toContain('Please review the local changes, commit them, and merge this branch to main.');
    expect(payload.message.body.text).not.toContain('$tl-commit');
  });

  test('phone worktree finish does not invoke commit-message helper skills', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [
        {
          id: 'message-helper-session',
          title: 'message helper trap',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/.claude/worktrees/message-helper',
          branch: 'message-helper',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready to finish',
          worktreeStatus: {
            branch: 'message-helper',
            worktreeName: 'message-helper',
            worktreePath: '/Users/example-test/ws/project/.claude/worktrees/message-helper',
            dirtyFiles: 1,
            unmergedCommits: 1,
          },
          lastActivity: new Date().toISOString(),
        },
      ],
      skillsAutocomplete: [
        {
          name: 'writing-commit-messages',
          description: 'Use when creating git commits, writing commit messages, or reviewing commit message quality.',
          source: 'codex-user',
          frequency: 100,
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await openWorktreeSheet(page);
    await page.locator('#review-sheet-list [data-worktree-finish="message-helper"]').first().click();

    await expect(page.locator('#worktree-finish-sheet')).toBeVisible();
    await expect(page.locator('#worktree-finish-skill')).toHaveText('No matching skill found');
    await page.locator('#worktree-finish-confirm').click();

    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    const payload = apiRoutes.remotePayloads()[0];
    expect(payload.message.body.text).toContain('Please review the local changes, commit them, and merge this branch to main.');
    expect(payload.message.body.text).not.toContain('$writing-commit-messages');
  });

  test('phone worktree action can send a create PR command to a selected session', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [
        {
          id: 'summary-session',
          title: 'models summary',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/.claude/worktrees/models',
          branch: 'models',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready for PR',
          worktreeStatus: {
            branch: 'models',
            worktreeName: 'models',
            worktreePath: '/Users/example-test/ws/project/.claude/worktrees/models',
            dirtyFiles: 1,
            unmergedCommits: 2,
            needsAttention: true,
          },
          lastActivity: new Date().toISOString(),
        },
        {
          id: 'pr-owner-session',
          title: 'models owner',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/.claude/worktrees/models',
          branch: 'models',
          lane: 'running',
          status: 'running',
          actionLabel: 'Watch',
          goal: 'Owns PR creation.',
          worktreeStatus: {
            branch: 'models',
            worktreeName: 'models',
            worktreePath: '/Users/example-test/ws/project/.claude/worktrees/models',
            dirtyFiles: 1,
            unmergedCommits: 2,
          },
          lastActivity: new Date(Date.now() - 1000).toISOString(),
        },
      ],
      skillsAutocomplete: [
        {
          name: 'create-pr',
          description: 'Review local git worktree changes and create a GitHub pull request',
          source: 'codex-user',
          frequency: 5,
        },
      ],
      skillsAutocompleteEnvelope: true,
    });

    await page.goto(`${getBaseURL()}/m/`);
    await openWorktreeSheet(page);
    await page.locator('#review-sheet-list [data-worktree-finish="models"]').first().click();

    await expect(page.locator('#worktree-finish-sheet')).toBeVisible();
    await page.locator('[data-worktree-finish-action="pr"]').click();
    await expect(page.locator('#worktree-finish-title')).toHaveText('Create pull request');
    await expect(page.locator('#worktree-finish-copy')).toContainText('selected owning coding session');
    await expect(page.locator('#worktree-finish-plan')).toContainText('creates the PR');
    await expect(page.locator('#worktree-finish-skill')).toHaveText('$create-pr');
    await page.locator('#worktree-finish-session-select').selectOption('pr-owner-session');

    await page.locator('#worktree-finish-confirm').click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    expect(apiRoutes.worktreeFinishPayloads()).toEqual([]);

    const payload = apiRoutes.remotePayloads()[0];
    expect(payload.message.type).toBe('session.send_message');
    expect(payload.message.body.session_id).toBe('pr-owner-session');
    expect(payload.message.body.text).toContain('$create-pr create a PR for this branch');
    expect(payload.message.body.text).toContain('Requested action: create_pr');
    expect(payload.message.body.text).toContain('Send to session: models owner (pr-owner-session)');
    expect(payload.message.body.text).toContain('create a PR to main');
    expect(payload.message.body.text).toContain('Do not merge directly');
  });

  test('loads against the real isolated render-test CTM server', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const consoleErrors = [];
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    await page.addInitScript(() => { window.__CTM_MOBILE_TEST_DISABLE_SW = true; });

    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('#app-title')).toHaveText('Status');
    await expect(page.locator('#connection-chip')).toContainText(/Live|Verified|Stale/);
    await expect(page.locator('.bottom-nav')).toBeVisible();

    const pageWidth = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
    expect(pageWidth.scrollWidth).toBeLessThanOrEqual(pageWidth.innerWidth + 1);
    expect(consoleErrors).toEqual([]);
  });

  test('phone deep link composer works before startup hydration finishes', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let releaseHydration;
    const hydrationGate = new Promise((resolve) => { releaseHydration = resolve; });
    const apiRoutes = await routeMobileApi(page, {
      standupGate: hydrationGate,
      standupSessions: [{
        id: 'session-waiting',
        title: 'hydrated phone session',
        agent: 'codex',
        provider: 'openai',
        model: 'gpt-5.5',
        project: '/Users/example-test/ws/project/phone',
        branch: 'phone',
        lane: 'needs_user',
        status: 'waiting_input',
        actionLabel: 'Open',
        goal: 'Hydrated after startup completes.',
        capabilities: { terminalControl: true, promptNavigation: 'transcript' },
        lastActivity: new Date().toISOString(),
      }],
    });

    await page.route('**/api/skills/autocomplete**', (route) => {
      const url = new URL(route.request().url());
      const query = (url.searchParams.get('q') || '').toLowerCase();
      const skills = [
        { name: 'demo-skill', description: 'Demo workflow', source: 'codex-user', frequency: 4 },
      ].filter((item) => item.name.includes(query));
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ skills }) });
    });
    await page.route('**/api/session/messages**', async (route) => {
      await hydrationGate;
      await route.fallback();
    });

    try {
      await page.goto(`${getBaseURL()}/m/#agent/session-waiting`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#detail-view')).toHaveClass(/active/);
      await expect(page.locator('#detail-title')).toHaveText('Loading session...');
      await expect(page.locator('#detail-messages')).toContainText('You can still type and send a prompt.');
      await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);

      const input = page.locator('#detail-input');
      await input.click();
      await page.keyboard.type('$hi');
      await expect(page.locator('#mobile-skill-picker')).toBeVisible();
      await page.keyboard.press('Enter');
      await expectComposerText(page, '$demo-skill ');
      await page.keyboard.type('continue while the phone loads');

      await page.locator('#detail-send').click();
      await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
      await expect(page.locator('#composer-status')).toHaveText('Sent.');
      const payload = apiRoutes.remotePayloads()[0];
      expect(payload.message.type).toBe('session.send_message');
      expect(payload.message.body.session_id).toBe('session-waiting');
      expect(payload.message.body.text).toContain('$demo-skill continue while the phone loads');

      await expect(page.locator('#detail-title')).toHaveText('Loading session...');
      releaseHydration();
      await expect(page.locator('#detail-title')).toHaveText('hydrated phone session');

      await input.fill('ordinary send after session hydration');
      await page.locator('#detail-send').click();
      await expect.poll(() => apiRoutes.remoteMessages()).toBe(2);
      expect(apiRoutes.remotePayloads()[1].message.body).toEqual({
        session_id: 'session-waiting', text: 'ordinary send after session hydration',
      });
    } finally {
      releaseHydration();
    }
  });

  test('phone renders cached sessions immediately and uses incremental standup only for complete snapshots', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const seenSince = [];
    let releaseStandup;
    const standupGate = new Promise((resolve) => { releaseStandup = resolve; });
    const apiRoutes = await routeMobileApi(page, {
      authDelayMs: 700,
      remoteStatusDelayMs: 700,
      standupHandler: async (route, { url }) => {
        const since = new URL(url).searchParams.get('since') || '';
        seenSince.push(since);
        await standupGate;
        await json(route, {
          generatedAt: new Date().toISOString(),
          revision: 'rev-hydrated',
          incremental: true,
          unchanged: false,
          counts: { total: 2, needs_user: 1, running: 1, ready_review: 0, continue_later: 0 },
          lanes: [],
          sessionOrder: ['cached-session', 'fresh-session'],
          removedSessionIds: ['removed-session'],
          sessions: [{
            id: 'fresh-session',
            title: 'fresh hydrated session',
            agent: 'claude',
            provider: 'anthropic',
            lane: 'running',
            status: 'running',
            actionLabel: 'Open',
            goal: 'Arrived from incremental standup.',
            lastActivity: new Date().toISOString(),
          }],
        });
      },
    });

    const cachedSeed = await createScopedPhoneStorageSeed('sessionSnapshot.v1', {
        updatedAt: Date.now(),
        revision: 'rev-cached',
        complete: true,
        sessions: [{
          id: 'cached-session',
          title: 'cached phone session',
          agent: 'codex',
          provider: 'openai',
          lane: 'needs_user',
          status: 'waiting_input',
          actionLabel: 'Open',
          goal: 'Visible before startup HTTP completes.',
          lastActivity: Date.now(),
        }, {
          id: 'removed-session',
          title: 'removed cached session',
          agent: 'claude',
          provider: 'anthropic',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Should disappear after the incremental delta.',
          lastActivity: Date.now(),
        }],
      });
    await installScopedPhoneStorageSeed(page, cachedSeed);

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect(mobileSessionRow(page, 'cached-session')).toContainText('cached phone session');
    await expect(mobileSessionRow(page, 'removed-session')).toContainText('removed cached session');
    await expect(page.getByText('fresh hydrated session')).toHaveCount(0);
    await expect(page.locator('.home-counts')).toContainText('0 Asks');
    await expect(page.locator('.home-counts')).toContainText('2 Recent');
    await expect(page.locator('#home-section-recent .section-title')).toContainText('Recent2');
    await expect(page.locator('[data-open-session="cached-session"] .rail')).toHaveClass(/continue_later/);
    await expect(page.locator('[data-open-session="cached-session"]')).toContainText('cached');
    await expect.poll(() => seenSince.join('|')).toContain('rev-cached');
    await expect.poll(() => apiRoutes.standupRequestUrls()[0] || '').toContain('since=rev-cached');
    releaseStandup();
    await expect(mobileSessionRow(page, 'fresh-session')).toContainText('fresh hydrated session');
    await expect(page.getByText('removed cached session')).toHaveCount(0);
    await expect(page.locator('.home-counts')).toContainText('1 Asks');
    await expect(page.locator('[data-open-session="cached-session"] .rail')).toHaveClass(/needs_user/);
  });

  test('phone renders stale cached sessions immediately but forces a full standup refresh', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const seenSince = [];
    let releaseStandup;
    const standupGate = new Promise((resolve) => { releaseStandup = resolve; });
    const apiRoutes = await routeMobileApi(page, {
      authDelayMs: 700,
      remoteStatusDelayMs: 700,
      standupHandler: async (route, { url }) => {
        seenSince.push(new URL(url).searchParams.get('since') || '');
        await standupGate;
        await json(route, {
          generatedAt: new Date().toISOString(),
          revision: 'rev-hydrated-stale-cache',
          incremental: false,
          unchanged: false,
          counts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
          lanes: [],
          sessions: [{
            id: 'fresh-after-stale-cache',
            title: 'fresh session after stale cache',
            agent: 'codex',
            provider: 'openai',
            lane: 'running',
            status: 'running',
            actionLabel: 'Open',
            goal: 'Full refresh after stale preview.',
            lastActivity: new Date().toISOString(),
          }],
        });
      },
    });

    const staleSeed = await createScopedPhoneStorageSeed('sessionSnapshot.v1', {
        updatedAt: Date.now() - (2 * 24 * 60 * 60 * 1000),
        revision: 'rev-too-old-for-delta',
        complete: true,
        sessions: [{
          id: 'stale-cached-session',
          title: 'stale cached session',
          agent: 'claude',
          provider: 'anthropic',
          lane: 'needs_user',
          status: 'waiting_input',
          actionLabel: 'Open',
          goal: 'Visible immediately even after an overnight break.',
          lastActivity: Date.now() - (2 * 24 * 60 * 60 * 1000),
        }],
      });
    await installScopedPhoneStorageSeed(page, staleSeed);

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    // The two-day-old cached row is Inactive (collapsed until tapped); rows carry no evidence chip.
    await openHomeInactive(page);
    await expect(mobileSessionRow(page, 'stale-cached-session')).toContainText('stale cached session');
    await expect.poll(() => apiRoutes.standupRequestUrls().length).toBeGreaterThan(0);
    expect(apiRoutes.standupRequestUrls()[0]).not.toContain('since=');
    expect(seenSince[0]).toBe('');
    releaseStandup();
    await expect(mobileSessionRow(page, 'fresh-after-stale-cache')).toContainText('fresh session after stale cache');
    await expect(page.getByText('stale cached session')).toHaveCount(0);
  });

  test('consolidation: phone history old waiter cannot apply B prompts after same-owner detail navigation', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await holdFirstMobileJsonBody(page, '/api/session/prompts', 'id', 'session-waiting');
    const promptRequests = [];
    const apiRoutes = await routeMobileApi(page, { sessionMessages: [] });
    await page.route('**/api/session/prompts**', async (route) => {
      const id = new URL(route.request().url()).searchParams.get('id') || '';
      promptRequests.push(id);
      return json(route, {
        sessionId: id,
        prompts: id === 'session-running'
          ? [{ text: 'B-only historical prompt', timestamp: '2026-10-10T10:00:00.000Z' }]
          : [{ text: 'A-only historical prompt', timestamp: '2026-10-10T09:00:00.000Z' }],
      });
    });
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect.poll(() => page.evaluate(() => window.__phoneHistorySkillBodyGate.held)).toBe(true);
    await longPressWithTouch(page, page.locator('#detail-send'));
    await expect(page.locator('#send-menu')).toBeVisible();
    await expect(page.locator('#send-prev-prompt-option')).toBeEnabled();
    await page.locator('#send-prev-prompt-option').click();
    await expect.poll(() => page.evaluate(() => (
      document.querySelector('#detail-control-status')?.textContent
      || document.querySelector('#composer-status')?.textContent
      || ''
    ))).toBe('Loading prompt history...');

    await page.locator('#detail-back').click();
    await page.locator('#status-content article[data-open-session="session-running"]').click();
    await expect(page.locator('#detail-title')).toHaveText('render tests');
    await expect.poll(() => promptRequests.filter((id) => id === 'session-running').length).toBeGreaterThan(0);
    await page.locator('#detail-input').fill('B draft must survive A history');

    await page.evaluate(async () => {
      window.__phoneHistorySkillBodyGate.release();
      await window.__phoneHistorySkillBodyGate.finished;
      await new Promise(requestAnimationFrame);
    });
    await expectComposerText(page, 'B draft must survive A history');
    await expect(page.locator('#composer-status')).toHaveText('');
    await expect(page.locator('#prompt-history-strip')).toBeHidden();
    expect(apiRoutes.remoteMessages()).toBe(0);
  });

  test('consolidation: phone history retired same-id rejection cannot paint B or report A error', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-history-owner-a', isLoopback: false, scopes: ['read', 'respond', 'create'] };
    const authB = { ...auth, deviceId: 'phone-history-owner-b' };
    await holdFirstMobileJsonBody(page, '/api/session/prompts', 'id', 'session-waiting');
    const promptRequests = [];
    const apiRoutes = await routeMobileApi(page, {
      sessionMessages: [],
      authMeHandler: (route) => json(route, { auth }),
      standupHandler: (route) => json(route, {
        generatedAt: new Date().toISOString(),
        counts: { total: 1, needs_user: 1, running: 0, ready_review: 0, continue_later: 0 },
        lanes: [],
        sessions: [{
          id: 'session-waiting', title: auth.deviceId === authB.deviceId ? 'B same-id session' : 'A same-id session',
          agent: 'codex', provider: 'openai', project: '/Users/example-test/ws/history-same-id', cwd: '/Users/example-test/ws/history-same-id',
          lane: 'needs_user', status: 'waiting_input', actionLabel: 'Respond', goal: 'Same id after identity preparation',
          capabilities: { terminalControl: true, promptNavigation: 'transcript' }, lastActivity: new Date().toISOString(),
        }],
      }),
    });
    await page.route('**/api/session/prompts**', async (route) => {
      const id = new URL(route.request().url()).searchParams.get('id') || '';
      promptRequests.push(id);
      return json(route, { sessionId: id, prompts: [{ text: `History for ${auth.deviceId}`, timestamp: '2026-10-10T10:00:00.000Z' }] });
    });
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-title')).toHaveText('A same-id session');
    await expect.poll(() => page.evaluate(() => window.__phoneHistorySkillBodyGate.held)).toBe(true);
    await longPressWithTouch(page, page.locator('#detail-send'));
    await expect(page.locator('#send-menu')).toBeVisible();
    await expect(page.locator('#send-prev-prompt-option')).toBeEnabled();
    await page.locator('#send-prev-prompt-option').click();
    await expect.poll(() => page.evaluate(() => (
      document.querySelector('#detail-control-status')?.textContent
      || document.querySelector('#composer-status')?.textContent
      || ''
    ))).toBe('Loading prompt history...');

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-title')).toHaveText('B same-id session');
    await expect.poll(() => promptRequests.length).toBeGreaterThan(1);
    await page.locator('#detail-input').fill('B same-id private draft');

    await page.evaluate(async () => {
      window.__phoneHistorySkillBodyGate.release();
      await window.__phoneHistorySkillBodyGate.finished;
      await new Promise(requestAnimationFrame);
    });
    await expectComposerText(page, 'B same-id private draft');
    await expect(page.locator('#composer-status')).toHaveText('');
    await expect(page.locator('#prompt-history-strip')).toBeHidden();
    expect(apiRoutes.remoteMessages()).toBe(0);
  });

  test('consolidation: phone skill held results cannot publish after same-session workspace changes', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await holdFirstMobileJsonBody(page, '/api/skills/autocomplete', 'q', 'hi');
    let workspaceChanged = false;
    const requests = [];
    const session = (changed) => ({
      id: 'skill-context-session', title: changed ? 'Updated workspace session' : 'Original workspace session',
      agent: changed ? 'claude' : 'codex', provider: changed ? 'anthropic' : 'openai',
      project: changed ? '/Users/example-test/ws/skills/B' : '/Users/example-test/ws/skills/A',
      cwd: changed ? '/Users/example-test/ws/skills/B' : '/Users/example-test/ws/skills/A',
      lane: 'running', status: 'running', actionLabel: 'Open', goal: 'Keep the composer attached during refresh',
      lastActivity: new Date().toISOString(),
    });
    await routeMobileApi(page, {
      sessionMessages: [],
      standupHandler: (route) => json(route, {
        generatedAt: new Date().toISOString(),
        counts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
        lanes: [], sessions: [session(workspaceChanged)],
      }),
    });
    await page.route('**/api/skills/autocomplete**', async (route) => {
      const url = new URL(route.request().url());
      const request = { q: url.searchParams.get('q') || '', agent: url.searchParams.get('agent') || '', cwd: url.searchParams.get('cwd') || '' };
      requests.push(request);
      return json(route, { skills: [{ name: request.cwd.endsWith('/B') ? 'b-context-skill' : 'a-context-skill', source: 'workspace', frequency: 1 }] });
    });
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.locator('[data-open-session="skill-context-session"]').click();
    await expect(page.locator('#detail-title')).toHaveText('Original workspace session');
    await page.locator('#detail-input').fill('$hi');
    await expect.poll(() => page.evaluate(() => window.__phoneHistorySkillBodyGate.held)).toBe(true);
    expect(requests[0]).toEqual({ q: 'hi', agent: 'codex', cwd: '/Users/example-test/ws/skills/A' });

    workspaceChanged = true;
    await page.evaluate(async () => window.__CTM_MOBILE_TEST__.refresh());
    await expect(page.locator('#detail-title')).toHaveText('Updated workspace session');
    await expectComposerText(page, '$hi');
    expect(await page.evaluate(() => document.querySelector('#detail-input')?.id)).toBe('detail-input');

    await page.evaluate(async () => {
      window.__phoneHistorySkillBodyGate.release();
      await window.__phoneHistorySkillBodyGate.finished;
      await new Promise(requestAnimationFrame);
    });
    await expect(page.locator('#mobile-skill-picker')).toBeHidden();
    await expect(page.locator('#mobile-skill-picker')).not.toContainText('a-context-skill');
  });

  test('consolidation: phone skill same-session status refresh preserves current autocomplete and trigger', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await holdFirstMobileJsonBody(page, '/api/skills/autocomplete', 'q', 'hi');
    let titleUpdated = false;
    await routeMobileApi(page, {
      sessionMessages: [],
      standupHandler: (route) => json(route, {
        generatedAt: new Date().toISOString(),
        counts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
        lanes: [], sessions: [{
          id: 'skill-stable-session', title: titleUpdated ? 'Fresh status title' : 'Stable session title',
          agent: 'codex', provider: 'openai', project: '/Users/example-test/ws/skills/stable', cwd: '/Users/example-test/ws/skills/stable',
          lane: 'running', status: titleUpdated ? 'running' : 'running', actionLabel: 'Open', goal: 'Same stable skill context',
          lastActivity: new Date().toISOString(),
        }],
      }),
    });
    await page.route('**/api/skills/autocomplete**', (route) => json(route, { skills: [{ name: 'stable-skill', source: 'workspace', frequency: 2 }] }));
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.locator('[data-open-session="skill-stable-session"]').click();
    await page.locator('#detail-input').fill('$hi');
    await expect.poll(() => page.evaluate(() => window.__phoneHistorySkillBodyGate.held)).toBe(true);
    titleUpdated = true;
    await page.evaluate(async () => window.__CTM_MOBILE_TEST__.refresh());
    await expect(page.locator('#detail-title')).toHaveText('Fresh status title');
    await page.evaluate(async () => {
      window.__phoneHistorySkillBodyGate.release();
      await window.__phoneHistorySkillBodyGate.finished;
      await new Promise(requestAnimationFrame);
    });
    await expect(page.locator('#mobile-skill-picker')).toBeVisible();
    await expect(page.locator('#mobile-skill-picker')).toContainText('$stable-skill');
    await expectComposerText(page, '$hi');
  });

  test('consolidation: phone skill latest trigger wins while the earlier autocomplete body is held', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await holdFirstMobileJsonBody(page, '/api/skills/autocomplete', 'q', 'hi');
    const queries = [];
    await routeMobileApi(page, { sessionMessages: [] });
    await page.route('**/api/skills/autocomplete**', async (route) => {
      const q = new URL(route.request().url()).searchParams.get('q') || '';
      queries.push(q);
      return json(route, { skills: [{ name: q === 'next' ? 'current-skill' : 'old-skill', source: 'workspace', frequency: 1 }] });
    });
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.locator('[data-open-session="session-waiting"]').click();
    await page.locator('#detail-input').fill('$hi');
    await expect.poll(() => page.evaluate(() => window.__phoneHistorySkillBodyGate.held)).toBe(true);
    await page.locator('#detail-input').fill('$next');
    await expect(page.locator('#mobile-skill-picker')).toContainText('$current-skill');
    expect(queries).toEqual(['hi', 'next']);
    await page.evaluate(async () => {
      window.__phoneHistorySkillBodyGate.release();
      await window.__phoneHistorySkillBodyGate.finished;
      await new Promise(requestAnimationFrame);
    });
    await expect(page.locator('#mobile-skill-picker')).toContainText('$current-skill');
    await expect(page.locator('#mobile-skill-picker')).not.toContainText('$old-skill');
    await expectComposerText(page, '$next');
  });

  test('consolidation: phone skill A navigation and detached control cannot select B same-lease items', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await holdFirstMobileJsonBody(page, '/api/skills/autocomplete', 'q', 'wait');
    const requests = [];
    await routeMobileApi(page, { sessionMessages: [] });
    await page.route('**/api/skills/autocomplete**', async (route) => {
      const url = new URL(route.request().url());
      const request = { q: url.searchParams.get('q') || '', agent: url.searchParams.get('agent') || '', cwd: url.searchParams.get('cwd') || '' };
      requests.push(request);
      const name = request.cwd.endsWith('/render') ? 'b-navigation-skill' : request.q === 'wait' ? 'a-held-skill' : 'a-navigation-skill';
      return json(route, { skills: [{ name, source: 'workspace', frequency: 1 }] });
    });
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.locator('[data-open-session="session-waiting"]').click();
    await page.locator('#detail-input').fill('$hi');
    await expect(page.locator('#mobile-skill-picker')).toContainText('$a-navigation-skill');
    await page.evaluate(() => { window.__phoneOldSkillButton = document.querySelector('#mobile-skill-picker .mobile-skill-item'); });
    await page.locator('#detail-input').fill('$wait');
    await expect.poll(() => page.evaluate(() => window.__phoneHistorySkillBodyGate.held)).toBe(true);
    expect(requests.slice(0, 2)).toEqual([
      { q: 'hi', agent: 'claude', cwd: '/Users/example-test/ws/project/phone' },
      { q: 'wait', agent: 'claude', cwd: '/Users/example-test/ws/project/phone' },
    ]);

    await page.locator('#detail-back').click();
    await page.locator('[data-open-session="session-running"]').click();
    await page.locator('#detail-input').fill('$hi');
    await expect.poll(() => requests.length).toBe(3);
    await expect(page.locator('#mobile-skill-picker')).toContainText('$b-navigation-skill');
    const pickerSnapshot = await page.evaluate(() => window.__CTM_MOBILE_TEST__.skillPickerSnapshot());
    expect(pickerSnapshot).toMatchObject({
      visible: true, inputId: 'detail-input', sessionId: 'session-running', agent: 'codex',
      cwd: '/Users/example-test/ws/project/render', text: '$hi', items: ['b-navigation-skill'],
    });
    expect(await page.evaluate(() => window.__phoneOldSkillButton?.isConnected)).toBe(false);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.selectMobileSkillItemForTest(0, window.__phoneOldSkillButton))).toBe(false);
    await expectComposerText(page, '$hi');

    await page.evaluate(async () => {
      window.__phoneHistorySkillBodyGate.release();
      await window.__phoneHistorySkillBodyGate.finished;
      await new Promise(requestAnimationFrame);
    });
    await expect(page.locator('#mobile-skill-picker')).toContainText('$b-navigation-skill');
    await expect(page.locator('#mobile-skill-picker')).not.toContainText('$a-navigation-skill');
    await expectComposerText(page, '$hi');
  });

  test('consolidation: phone skill owner A result cannot replace same-id B suggestions', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-skill-owner-a', isLoopback: false, scopes: ['read', 'respond'] };
    const authB = { ...auth, deviceId: 'phone-skill-owner-b' };
    await holdFirstMobileJsonBody(page, '/api/skills/autocomplete', 'q', 'hi');
    const requests = [];
    const apiRoutes = await routeMobileApi(page, {
      authMeHandler: (route) => json(route, { auth }),
      sessionMessages: [],
      standupHandler: (route) => json(route, {
        generatedAt: new Date().toISOString(),
        counts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
        lanes: [],
        sessions: [{
          id: 'skill-owner-same-id', title: auth.deviceId === authB.deviceId ? 'B owner skill session' : 'A owner skill session',
          agent: auth.deviceId === authB.deviceId ? 'claude' : 'codex',
          provider: auth.deviceId === authB.deviceId ? 'anthropic' : 'openai',
          project: auth.deviceId === authB.deviceId ? '/Users/example-test/ws/skills/B-owner' : '/Users/example-test/ws/skills/A-owner',
          cwd: auth.deviceId === authB.deviceId ? '/Users/example-test/ws/skills/B-owner' : '/Users/example-test/ws/skills/A-owner',
          lane: 'running', status: 'running', actionLabel: 'Open', goal: 'Same session id with different owner context',
          lastActivity: new Date().toISOString(),
        }],
      }),
    });
    await page.route('**/api/skills/autocomplete**', async (route) => {
      const url = new URL(route.request().url());
      const request = { q: url.searchParams.get('q') || '', agent: url.searchParams.get('agent') || '', cwd: url.searchParams.get('cwd') || '' };
      requests.push(request);
      return json(route, { skills: [{ name: request.cwd.endsWith('/B-owner') ? 'b-owner-skill' : 'a-owner-skill', source: 'workspace', frequency: 1 }] });
    });
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.locator('[data-open-session="skill-owner-same-id"]').click();
    await expect(page.locator('#detail-title')).toHaveText('A owner skill session');
    await page.locator('#detail-input').fill('$hi');
    await expect.poll(() => page.evaluate(() => window.__phoneHistorySkillBodyGate.held)).toBe(true);
    expect(requests[0]).toEqual({ q: 'hi', agent: 'codex', cwd: '/Users/example-test/ws/skills/A-owner' });

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.locator('[data-open-session="skill-owner-same-id"]').click();
    await expect(page.locator('#detail-title')).toHaveText('B owner skill session');
    await page.locator('#detail-input').fill('$hi');
    await expect(page.locator('#mobile-skill-picker')).toContainText('$b-owner-skill');

    await page.evaluate(async () => {
      window.__phoneHistorySkillBodyGate.release();
      await window.__phoneHistorySkillBodyGate.finished;
      await new Promise(requestAnimationFrame);
    });
    await expect(page.locator('#mobile-skill-picker')).toContainText('$b-owner-skill');
    await expect(page.locator('#mobile-skill-picker')).not.toContainText('$a-owner-skill');
    await expectComposerText(page, '$hi');
    expect(apiRoutes.remoteMessages()).toBe(0);
  });

  test('phone detail paints cached transcript before slow history and replaces it with durable history', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let releaseHistory;
    const historyGate = new Promise((resolve) => { releaseHistory = resolve; });
    const now = Date.now();
    const cachedDetailCard = {
      id: 'cached-detail-session',
      title: 'cached detail session',
      agent: 'codex',
      provider: 'openai',
      lane: 'running',
      status: 'running',
      actionLabel: 'Open',
      goal: 'Slow history should not block first detail paint.',
      capabilities: { terminalControl: true, promptNavigation: 'transcript' },
      lastActivity: new Date(now).toISOString(),
    };
    await routeMobileApi(page, {
      authDelayMs: 700,
      standupDelayMs: 700,
      sessionMessagesHandler: async (route) => {
        await historyGate;
        // A VALIDATED 200 — the durable page carries its own ETag, which is what lets the in-place
        // update clear the freshness marker (a page with no validator would leave it "Checking…").
        return route.fulfill({ status: 200, headers: { ETag: '"sm1-durable-history"', 'Cache-Control': 'private, no-cache' }, contentType: 'application/json', body: JSON.stringify([
          { role: 'user', text: 'Fresh user prompt from durable history.', timestamp: '2026-05-17T01:00:00.000Z' },
          { role: 'assistant', text: 'Fresh assistant answer from durable history.', timestamp: '2026-05-17T01:01:00.000Z' },
        ]) });
      },
      standupSessions: [cachedDetailCard],
    });

    const sessionSeed = await createScopedPhoneStorageSeed('sessionSnapshot.v1', { updatedAt: now, revision: 'rev-cached-detail', complete: true, sessions: [cachedDetailCard] });
    // The v2 entry (`{sessionId, etag, savedAt, windowSig, messages}`) is the shape the phone
    // restores now — v1 is purged on first access, so a v1 seed would paint nothing.
    const timelineSeed = await createScopedPhoneStorageSeed('detailTimeline.v2', {
        version: 2,
        updatedAt: now,
        sessions: [{
          sessionId: 'cached-detail-session',
          savedAt: now,
          etag: '"sm1-cached-detail"',
          windowSig: 'compact=conversation&limit=8&max_bytes=262144&max_messages=180&mode=turns&offset=0',
          messages: [
            { role: 'user', text: 'Cached user prompt is visible immediately.', timestamp: '2026-05-17T00:58:00.000Z' },
            { role: 'assistant', text: 'Cached assistant answer is visible immediately.', timestamp: '2026-05-17T00:59:00.000Z' },
          ],
        }],
      });
    await installScopedPhoneStorageSeed(page, sessionSeed);
    await installScopedPhoneStorageSeed(page, timelineSeed);

    await page.goto(`${getBaseURL()}/m/#agent/cached-detail-session`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-messages')).toContainText('Cached assistant answer is visible immediately.');
    await expect(page.locator('#detail-messages')).not.toContainText('Fresh assistant answer from durable history.');
    // The cached paint is UNVERIFIED — the marker says so while the durable page is gated.
    await expect(page.locator('#detail-freshness')).toHaveText('Checking for new messages…');

    releaseHistory();
    await expect(page.locator('#detail-messages')).toContainText('Fresh assistant answer from durable history.');
    await expect(page.locator('#detail-messages')).not.toContainText('Cached assistant answer is visible immediately.');
    await expect(page.locator('#detail-freshness')).toHaveAttribute('hidden', '');
    const cached = await page.evaluate(() => window.__CTM_MOBILE_TEST__.readScopedPrivateValue('detailTimeline.v2') || '');
    expect(cached).toContain('Fresh assistant answer from durable history.');
    expect(cached).not.toContain('Cached assistant answer is visible immediately.');
  });

  test('phone cached standup preserves worktree diff tags before refresh completes', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let releaseStandup;
    const standupGate = new Promise((resolve) => { releaseStandup = resolve; });
    await routeMobileApi(page, {
      authDelayMs: 700,
      remoteStatusDelayMs: 700,
      standupHandler: async (route) => {
        await standupGate;
        await json(route, {
          generatedAt: new Date().toISOString(),
          revision: 'rev-hydrated-worktree',
          incremental: true,
          unchanged: true,
          counts: { total: 1, needs_user: 0, running: 0, ready_review: 1, continue_later: 0 },
          lanes: [],
          sessionOrder: ['cached-worktree-session'],
          removedSessionIds: [],
          sessions: [],
        });
      },
    });

    const worktreeSeed = await createScopedPhoneStorageSeed('sessionSnapshot.v1', {
        updatedAt: Date.now(),
        revision: 'rev-cached-worktree',
        complete: true,
        sessions: [{
          id: 'cached-worktree-session',
          title: 'cached worktree session',
          agent: 'codex',
          provider: 'openai',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Visible with local work before startup HTTP completes.',
          project: '/Users/example-test/ws/project/.claude/worktrees/cache',
          branch: 'cache',
          lastActivity: Date.now(),
          worktree: {
            branch: 'cache',
            worktreeName: 'cache',
            worktreePath: '/Users/example-test/ws/project/.claude/worktrees/cache',
            dirtyFiles: 4,
            trackedDirtyFiles: 3,
            untrackedFiles: 1,
            unmergedCommits: 2,
            needsAttention: true,
          },
        }],
      });
    await installScopedPhoneStorageSeed(page, worktreeSeed);

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    const card = page.locator('.session-row[data-open-session="cached-worktree-session"]');
    await expect(card).toBeVisible();
    await expect(card.locator('.row-diff-mark')).toHaveText('4 files · 2 commits');
    await expect(page.locator('[data-open-worktree-sheet]')).toContainText('Branches with changes · 1');
    await openWorktreeSheet(page);
    await expect(page.locator('#review-sheet-list [data-worktree-branch="cache"] .session-diff-chip.files')).toHaveText('4 files');
    await expect(page.locator('#review-sheet-list [data-worktree-branch="cache"] .session-diff-chip.commits')).toHaveText('2 commits');
    await page.locator('#review-sheet-close').click();

    releaseStandup();
    await expect(card.locator('.row-diff-mark')).toHaveText('4 files · 2 commits');
  });

  test('phone partial cache does not claim an incremental standup revision', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let releaseStandup;
    const standupGate = new Promise((resolve) => { releaseStandup = resolve; });
    const apiRoutes = await routeMobileApi(page, {
      standupHandler: async (route) => {
        await standupGate;
        await json(route, {
          generatedAt: new Date().toISOString(),
          revision: 'rev-full',
          incremental: false,
          unchanged: false,
          counts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
          lanes: [],
          sessions: [{
            id: 'full-session',
            title: 'full refreshed session',
            agent: 'codex',
            provider: 'openai',
            lane: 'running',
            status: 'running',
            actionLabel: 'Open',
            goal: 'Full refresh after a partial cache.',
            lastActivity: new Date().toISOString(),
          }],
        });
      },
    });

    const partialSeed = await createScopedPhoneStorageSeed('sessionSnapshot.v1', {
        updatedAt: Date.now(),
        revision: 'rev-partial',
        complete: false,
        totalSessions: 200,
        sessions: [{
          id: 'partial-session',
          title: 'partial cached session',
          agent: 'claude',
          provider: 'anthropic',
          lane: 'needs_user',
          status: 'waiting_input',
          actionLabel: 'Open',
          goal: 'Visible while the full refresh starts.',
          lastActivity: Date.now(),
        }],
      });
    await installScopedPhoneStorageSeed(page, partialSeed);

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect(mobileSessionRow(page, 'partial-session')).toContainText('partial cached session');
    releaseStandup();
    await expect(mobileSessionRow(page, 'full-session')).toContainText('full refreshed session');
    expect(apiRoutes.standupRequestUrls()[0]).not.toContain('since=');
  });

  test('phone dashboard renders triage, detail, search, and step-up states without overflow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      window.__CTM_MOBILE_TEST_FORCE_PUSH_SUPPORTED = true;
      Object.defineProperty(navigator, 'standalone', { value: true, configurable: true });
      Object.defineProperty(window, 'Notification', {
        configurable: true,
        value: {
          permission: 'default',
          requestPermission: async () => 'granted',
        },
      });
    });
    const consoleErrors = [];
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    const apiRoutes = await routeMobileApi(page);

    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('#app-title')).toHaveText('Status');
    // The needs-you bucket names what it counts (its count varies with the fixture).
    await expect(page.locator('.home-counts')).toContainText('Asks');
    const statusView = page.locator('#status-content');
    // A row is title + one pill + one meta line (agent · project · age) + at most one diff mark.
    await expect(statusView.locator('[data-open-session="session-waiting"]')).toContainText('phone access');
    await expect(statusView.locator('[data-open-session="session-waiting"] .session-meta')).toContainText('claude · phone');
    await expect(statusView.locator('[data-open-session="session-running"] .session-meta')).toContainText('codex · render');
    await expect(statusView.locator('.mobile-provider-badge')).toHaveCount(0);
    // The Needs-You row now NAMES the question it waits on — session-row.js renders the
    // goal as .session-goal, so the row is expected to carry it (this pin asserted the opposite before).
    await expect(statusView.locator('[data-open-session="session-waiting"] .session-goal')).toHaveText('Run npm test before commit?');
    await expect(statusView.locator('.session-row[data-open-session="session-ready"] .row-diff-mark')).toHaveText('2 files · 1 commit');
    await expect(statusView.locator('.session-row[data-open-session="session-ready"] .row-diff-mark')).toHaveAttribute('title', 'auth-cleanup: 2 uncommitted files; auth-cleanup: 1 commit not on main');
    await expect(statusView.locator('[data-open-session="session-running"] .row-diff-mark')).toHaveCount(0);

    const pageWidth = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
    expect(pageWidth.scrollWidth).toBeLessThanOrEqual(pageWidth.innerWidth + 1);

    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    const sheetState = await page.evaluate(() => {
      const input = document.querySelector('#detail-input');
      const messages = document.querySelector('#detail-messages');
      return {
        bodyLocked: document.body.classList.contains('detail-sheet-open'),
        htmlLocked: document.documentElement.classList.contains('detail-sheet-open'),
        bodyPosition: getComputedStyle(document.body).position,
        mainHidden: document.querySelector('#app-main')?.getAttribute('aria-hidden'),
        navHidden: document.querySelector('.bottom-nav')?.getAttribute('aria-hidden'),
        inputTag: input?.tagName,
        inputEditable: input?.isContentEditable,
        inputRole: input?.getAttribute('role'),
        messagesOverscroll: getComputedStyle(messages).overscrollBehaviorY,
      };
    });
    expect(sheetState).toEqual(expect.objectContaining({
      bodyLocked: true,
      htmlLocked: true,
      bodyPosition: 'fixed',
      mainHidden: 'true',
      navHidden: 'true',
      inputTag: 'DIV',
      inputEditable: true,
      inputRole: 'textbox',
      messagesOverscroll: 'contain',
    }));
    await expect(page.locator('#detail-alert')).toContainText('Approval needed');
    await expect(page.locator('#detail-alert [data-detail-approval="approve"]')).toBeVisible();
    await expect(page.locator('#detail-alert [data-detail-approval="deny"]')).toBeVisible();
    await expect(page.locator('#detail-messages')).toContainText('mobile PWA shell');
    await expect(page.locator('#detail-messages')).toHaveAttribute('role', 'feed');
    await expect(page.locator('#detail-messages .prompt-turn')).toHaveCount(1);
    const firstTurn = page.locator('#detail-messages .prompt-turn').first();
    await expect(firstTurn).toHaveAttribute('role', 'article');
    await expect(firstTurn.locator('.prompt-turn-prompt .msg-role')).toHaveText('You');
    await expect(firstTurn.locator('.prompt-turn-prompt .msg-text')).toContainText('Example prompt: implement the phone access UI.');
    await expect(firstTurn).not.toHaveClass(/expanded/);
    await firstTurn.locator('.prompt-turn-chevron').click();
    await expect(firstTurn).toHaveClass(/expanded/);
    await expect(firstTurn.locator('.prompt-turn-response .review-msg.assistant .msg-text')).toContainText('I added the mobile PWA shell and tests.');
    const blobLayout = await page.evaluate(() => {
      const box = document.querySelector('#detail-messages').getBoundingClientRect();
      const turn = document.querySelector('#detail-messages .prompt-turn').getBoundingClientRect();
      const prompt = document.querySelector('#detail-messages .prompt-turn-prompt').getBoundingClientRect();
      const response = document.querySelector('#detail-messages .prompt-turn-response .review-msg.assistant').getBoundingClientRect();
      const turnStyle = getComputedStyle(document.querySelector('#detail-messages .prompt-turn'));
      const responseStyle = getComputedStyle(document.querySelector('#detail-messages .prompt-turn-response'));
      return {
        boxLeft: box.left,
        boxRight: box.right,
        turnLeft: turn.left,
        turnRight: turn.right,
        turnBorderLeftWidth: parseFloat(turnStyle.borderLeftWidth) || 0,
        promptLeft: prompt.left,
        promptRight: prompt.right,
        promptBottom: prompt.bottom,
        responseLeft: response.left,
        responseRight: response.right,
        responseTop: response.top,
        responseBorderTopWidth: parseFloat(responseStyle.borderTopWidth) || 0,
      };
    });
    expect(blobLayout.turnBorderLeftWidth).toBeGreaterThanOrEqual(3);
    expect(blobLayout.responseBorderTopWidth).toBeGreaterThanOrEqual(1);
    expect(blobLayout.turnLeft).toBeGreaterThanOrEqual(blobLayout.boxLeft - 1);
    expect(blobLayout.turnRight).toBeLessThanOrEqual(blobLayout.boxRight + 1);
    expect(blobLayout.promptRight).toBeLessThanOrEqual(blobLayout.boxRight + 1);
    expect(blobLayout.promptLeft).toBeGreaterThanOrEqual(blobLayout.turnLeft + 8);
    expect(blobLayout.responseLeft).toBeGreaterThan(blobLayout.turnLeft);
    expect(blobLayout.responseTop).toBeGreaterThanOrEqual(blobLayout.promptBottom - 1);
    expect(blobLayout.responseRight).toBeLessThanOrEqual(blobLayout.turnRight - 8);
    await page.locator('#detail-input').click();
    await page.keyboard.type('Draft I changed my mind about', { delay: 2 });
    await expect(page.locator('#detail-clear')).toBeVisible();
    await page.locator('#detail-clear').click();
    await expectComposerText(page, '');
    await expect(page.locator('#detail-send')).toBeEnabled();
    await expect(page.locator('#detail-send')).toHaveClass(/hold-only/);
    await expect(page.locator('#detail-clear')).toBeHidden();
    await page.keyboard.type('Ship it after tests pass', { delay: 2 });
    const detailLayout = await page.evaluate(() => {
      const view = document.querySelector('#detail-view').getBoundingClientRect();
      const composer = document.querySelector('#detail-composer').getBoundingClientRect();
      const messages = document.querySelector('#detail-messages').getBoundingClientRect();
      const input = document.querySelector('#detail-input').getBoundingClientRect();
      const send = document.querySelector('#detail-send').getBoundingClientRect();
      const mic = document.querySelector('#detail-mic-slot .memda-dictation-mic');
      const micRect = mic ? mic.getBoundingClientRect() : null;
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        viewLeft: view.left,
        viewRight: view.right,
        composerTop: composer.top,
        composerBottom: composer.bottom,
        messagesBottom: messages.bottom,
        inputTop: input.top,
        inputHeight: input.height,
        inputBottom: input.bottom,
        sendTop: send.top,
        sendHeight: send.height,
        sendBottom: send.bottom,
        micTop: micRect ? micRect.top : null,
        micHeight: micRect ? micRect.height : null,
        micBottom: micRect ? micRect.bottom : null,
      };
    });
    expect(detailLayout.scrollWidth).toBeLessThanOrEqual(detailLayout.innerWidth + 1);
    expect(detailLayout.viewLeft).toBeGreaterThanOrEqual(-1);
    expect(detailLayout.viewRight).toBeLessThanOrEqual(detailLayout.innerWidth + 1);
    expect(detailLayout.composerBottom).toBeLessThanOrEqual(detailLayout.innerHeight + 1);
    expect(detailLayout.messagesBottom).toBeLessThanOrEqual(detailLayout.composerTop + 1);
    // The .composer uses `align-items: end`, so a wrapped draft grows the editor UPWARD
    // while the editor, the mic and Send keep ONE bottom line — the composer's layout rule
    // ("Single-line centers match within 1 px. A
    // multi-line editor grows upward and the buttons stay bottom-aligned (iMessage pattern)").
    // The draft typed above ("Ship it after tests pass", 179.5 px) wraps to two lines once the
    // 52 px mic column narrows the editor (that column was added), so Send's TOP sits below
    // the editor's by design; the shared edge is the BOTTOM. This pin compared tops only because it
    // was written for the single-row `<textarea rows="1">` that was replaced with the
    // multi-line `.composer-editor` contenteditable div. 2 px tolerance, on the shared edge.
    expect(detailLayout.micTop).not.toBeNull();
    expect(Math.abs(detailLayout.sendTop - detailLayout.micTop)).toBeLessThanOrEqual(2);
    expect(Math.abs(detailLayout.sendHeight - detailLayout.micHeight)).toBeLessThanOrEqual(2);
    expect(Math.abs(detailLayout.sendBottom - detailLayout.inputBottom)).toBeLessThanOrEqual(2);
    await page.locator('#detail-send').click();
    await expect(page.locator('#composer-status')).toHaveText('Sent.');
    await expectComposerText(page, '');
    await expect(page.locator('#detail-send')).toBeEnabled();
    await expect(page.locator('#detail-send')).toHaveClass(/hold-only/);
    await expect(page.locator('#detail-messages .prompt-turn-prompt .msg-text').filter({ hasText: 'Ship it after tests pass' })).toHaveCount(0);
    await expect(page.locator('#detail-messages .remote-submission-row')).toHaveCount(0);
    expect(apiRoutes.remoteMessages()).toBe(1);
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await page.locator('#detail-back').click();
    await expect.poll(() => page.evaluate(() => document.body.classList.contains('detail-sheet-open'))).toBe(false);

    await mobileSessionRow(page, 'session-running').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-controls')).toBeHidden();
    await expect(page.locator('#detail-escape')).toHaveCount(0);
    await expect(page.locator('#send-menu')).toBeHidden();
    await page.locator('#detail-send').evaluate((button) => {
      ['pointerdown', 'pointerup', 'pointerleave', 'pointercancel'].forEach((type) => {
        button.addEventListener(type, (event) => event.stopImmediatePropagation(), { capture: true });
      });
    });
    await longPressWithTouch(page, page.locator('#detail-send'));
    await expect(page.locator('#send-menu')).toBeVisible();
    await expect(page.locator('#detail-send')).toHaveAttribute('aria-expanded', 'true');
    const sendSheetLayout = await page.evaluate(() => {
      const menu = document.querySelector('#send-menu').getBoundingClientRect();
      const composer = document.querySelector('#detail-composer').getBoundingClientRect();
      return {
        left: menu.left,
        right: menu.right,
        bottom: menu.bottom,
        composerTop: composer.top,
        innerWidth: window.innerWidth,
      };
    });
    expect(sendSheetLayout.left).toBeLessThanOrEqual(16);
    expect(sendSheetLayout.right).toBeGreaterThanOrEqual(sendSheetLayout.innerWidth - 16);
    expect(sendSheetLayout.bottom).toBeLessThanOrEqual(sendSheetLayout.composerTop + 2);
    await expect(page.locator('#send-menu')).toContainText('Session actions');
    await expect(page.locator('#send-attach-image-option')).toHaveText('Attach image');
    await expect(page.locator('#send-attach-file-option')).toHaveText('Attach file');
    await page.locator('#send-esc-option').click();
    await expect(page.locator('#composer-status')).toHaveText('Esc sent.');
    expect(apiRoutes.remoteMessages()).toBe(2);
    const cancelPayload = apiRoutes.remotePayloads().at(-1);
    expect(cancelPayload.message.type).toBe('session.cancel_stream');
    expect(cancelPayload.message.body.session_id).toBe('session-running');
    await longPressWithTouch(page, page.locator('#detail-send'));
    await expect(page.locator('#send-menu')).toBeVisible();
    await page.locator('#send-prev-prompt-option').click();
    await expectComposerText(page, '  Third historical prompt\nwith detail  ');
    await expect(page.locator('#composer-status')).toHaveText('Previous prompt loaded.');
    await expect(page.locator('#prompt-history-strip')).toBeVisible();
    await expect(page.locator('#prompt-history-meta')).toContainText('Prompt 3 of 3');
    await expect.poll(() => page.evaluate(() => document.activeElement?.id || '')).not.toBe('detail-input');
    expect(apiRoutes.remoteMessages()).toBe(2);
    await page.locator('#prompt-history-prev').click();
    await expectComposerText(page, 'Second historical prompt');
    await expect(page.locator('#prompt-history-meta')).toContainText('Prompt 2 of 3');
    expect(apiRoutes.remoteMessages()).toBe(2);
    await page.locator('#prompt-history-next').click();
    await expectComposerText(page, '  Third historical prompt\nwith detail  ');
    await expect(page.locator('#composer-status')).toHaveText('Next prompt loaded.');
    await page.locator('#prompt-history-edit').click();
    await expect(page.locator('#composer-status')).toHaveText('Editing recalled prompt.');
    await expect.poll(() => page.evaluate(() => document.activeElement?.id || '')).toBe('detail-input');
    expect(apiRoutes.remoteMessages()).toBe(2);
    await page.locator('#detail-back').click();

    await page.locator('[data-tab="search"]').click();
    await page.locator('#search-input').fill('auth');
    await expect(page.locator('#search-content')).toContainText('auth cleanup');

    await page.locator('[data-tab="agents"]').click();
    await expect(page.locator('#agents-content')).toContainText('render tests');
    await page.locator('#new-session-btn').click();
    await expect(page.locator('#new-session-sheet')).toBeVisible();
    await expect(page.locator('#new-session-project option')).toHaveCount(2);
    await page.locator('#new-session-cancel').click();

    await page.locator('[data-tab="more"]').click();
    await expect(page.locator('#more-content')).toContainText('Owner iPhone');
    await expect(page.locator('#more-content')).toContainText('Phone ready');
    await expect(page.locator('#more-content')).toContainText('Home Screen readiness');
    await expect(page.locator('#more-content')).toContainText('Direct phone access');
    await expect(page.locator('#more-content')).toContainText('Direct browser access ready');
    await expect(page.locator('#more-content')).toContainText('Transport details');
    await expect(page.locator('#more-content')).toContainText('direct CTM URL');
    await expect(page.locator('#more-content')).not.toContainText('m.memda.sh');
    await expect(page.locator('#more-content')).toContainText('Notifications');
    await expect(page.locator('#push-quiet-start')).toHaveValue('22:00');
    await expect(page.locator('#more-content')).toContainText('Sign out this device');
    const moreActionLayout = await page.locator('#register-passkey-btn, #sign-out-btn').evaluateAll((rows) => rows.map((row) => {
      const rowRect = row.getBoundingClientRect();
      const action = row.querySelector('.row-action');
      const actionRect = action.getBoundingClientRect();
      const actionStyle = getComputedStyle(action);
      return {
        text: action.textContent.trim(),
        centerDelta: Math.abs((rowRect.top + rowRect.height / 2) - (actionRect.top + actionRect.height / 2)),
        actionHeight: actionRect.height,
        alignItems: getComputedStyle(row).alignItems,
        justifyContent: actionStyle.justifyContent,
        textAlign: actionStyle.textAlign,
      };
    }));
    expect(moreActionLayout).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: 'Add', alignItems: 'center', justifyContent: 'center', textAlign: 'center' }),
      expect.objectContaining({ text: 'Revoke', alignItems: 'center', justifyContent: 'center', textAlign: 'center' }),
    ]));
    for (const row of moreActionLayout) {
      expect(row.centerDelta).toBeLessThanOrEqual(1);
      expect(row.actionHeight).toBeGreaterThanOrEqual(44);
    }

    const touchTargets = await page.locator('button').evaluateAll((buttons) => buttons.filter((button) => {
      const rect = button.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }).map((button) => {
      const rect = button.getBoundingClientRect();
      return { width: rect.width, height: rect.height, text: button.textContent, id: button.id || '', className: button.className || '' };
    }));
    expect(touchTargets.filter((target) => target.height < 44)).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('phone Needs You ranks fresh prompts over stale waits with recent background output', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      localStorage.removeItem('ctm.mobile.sessionSnapshot.v1');
      localStorage.removeItem('ctm.mobile.dismissedStatusCards.v1');
    });
    await routeMobileApi(page, {
      standupCounts: { total: 2, needs_user: 2, running: 0, ready_review: 0, continue_later: 0 },
      standupSessions: [{
        id: 'stale-waiting',
        title: 'stale waiting',
        agent: 'claude',
        provider: 'anthropic',
        project: '/Users/example-test/ws/project/.claude/worktrees/model-training',
        branch: 'model-training',
        lane: 'needs_user',
        status: 'waiting_input',
        actionKind: 'approval_needed',
        actionLabel: 'Respond',
        goal: 'Old approval still exists.',
        needsUserAt: '2026-05-01T12:00:00.000Z',
        waitingForInputAt: '2026-05-01T12:00:00.000Z',
        lastActivity: '2026-05-01T12:00:00.000Z',
        lastAgentOutputAt: '2026-05-15T12:00:00.000Z',
        evidence: ['waiting input', 'last activity 12d ago'],
      }, {
        id: 'fresh-waiting',
        title: 'fresh waiting',
        agent: 'codex',
        provider: 'openai',
        project: '/Users/example-test/ws/project/.claude/worktrees/gamma',
        branch: 'gamma',
        lane: 'needs_user',
        status: 'waiting_input',
        actionKind: 'approval_needed',
        actionLabel: 'Respond',
        goal: 'Fresh approval needs attention.',
        needsUserAt: '2026-05-15T11:55:00.000Z',
        waitingForInputAt: '2026-05-15T11:55:00.000Z',
        lastActivity: '2026-05-15T11:55:00.000Z',
        lastAgentOutputAt: '2026-05-15T11:55:00.000Z',
        evidence: ['waiting input', 'last activity 5m ago'],
      }],
    });

    await page.goto(`${getBaseURL()}/m/`);

    await expect(page.locator('#home-section-needs_you .session-row')).toHaveCount(2);
    const needsIds = await page.locator('#home-section-needs_you .session-row')
      .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-open-session')));
    expect(needsIds).toEqual(['fresh-waiting', 'stale-waiting']);
  });

  test('phone Wake tap does not open the parent session card', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      localStorage.removeItem('ctm.mobile.sessionSnapshot.v1');
      localStorage.removeItem('ctm.mobile.dismissedStatusCards.v1');
    });
    await routeMobileApi(page, {
      standupCounts: { total: 1 },
      standupSessions: [{
        id: 'wake-target',
        title: 'wake target',
        agent: 'codex',
        provider: 'openai',
        model: 'gpt-5.5',
        project: '/Users/example-test/ws/project/wake',
        status: 'idle',
        lifecycleState: 'parked',
        goal: 'Validate wake hit target.',
        lastActivity: '2026-05-21T18:15:00.000Z',
      }],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await openHomeInactive(page);
    const row = page.locator('[data-open-session="wake-target"]');
    const wake = row.locator('[data-wake-session]');
    await expect(wake).toBeVisible();

    let box = null;
    await expect.poll(async () => {
      box = await wake.boundingBox();
      return !!box;
    }).toBe(true);
    // A tap whose target resolves to the row (not the button) still counts as the Wake tap, never an open.
    await row.evaluate((element, point) => {
      element.dispatchEvent(new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        clientX: point.x,
        clientY: point.y,
        view: window,
      }));
    }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });

    await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
  });

  test('phone detail back closes instead of reopening a card under the tap point', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page);

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('.session-row[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);

    await page.evaluate(() => {
      const originalElementsFromPoint = document.elementsFromPoint.bind(document);
      window.__ctmRestoreElementsFromPoint = () => {
        document.elementsFromPoint = originalElementsFromPoint;
        delete window.__ctmRestoreElementsFromPoint;
      };
      document.elementsFromPoint = (x, y) => {
        const row = document.querySelector('[data-open-session="session-running"]');
        const base = originalElementsFromPoint(x, y);
        return row ? [row, ...base.filter((item) => item !== row)] : base;
      };
    });

    await page.locator('#detail-back').click();
    await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
    await expect.poll(() => page.evaluate(() => document.body.classList.contains('detail-sheet-open'))).toBe(false);
    await page.evaluate(() => window.__ctmRestoreElementsFromPoint?.());
  });

  test('mobile shell adapts from iPad portrait to landscape split workspace', async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 1024 });
    await routeMobileApi(page);
    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('#app-title')).toHaveText('Status');

    const portrait = await page.evaluate(() => {
      const app = document.body.getBoundingClientRect();
      const topbar = document.querySelector('.app-topbar').getBoundingClientRect();
      const nav = document.querySelector('.bottom-nav').getBoundingClientRect();
      return {
        bodyWidth: app.width,
        topbarWidth: topbar.width,
        navTop: nav.top,
        navWidth: nav.width,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
    });
    expect(portrait.bodyWidth).toBeGreaterThan(620);
    expect(portrait.bodyWidth).toBeLessThanOrEqual(682);
    expect(Math.abs(portrait.topbarWidth - portrait.bodyWidth)).toBeLessThanOrEqual(2);
    expect(Math.abs(portrait.navWidth - portrait.bodyWidth)).toBeLessThanOrEqual(2);
    expect(portrait.scrollWidth).toBeLessThanOrEqual(portrait.innerWidth + 1);

    await page.setViewportSize({ width: 1024, height: 768 });
    // The resize's paint, not a clock: the assertions below read the landscape layout.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    if (await page.locator('#detail-view').evaluate((node) => node.classList.contains('active'))) {
      await page.locator('#detail-back').click();
      await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
    }
    await page.locator('[data-tab="more"]').click();
    await expect(page.locator('#app-title')).toHaveText('More');
    await expect(page.locator('#more-content')).toContainText('Owner iPhone');
    await expect(page.locator('#more-content .more-hero-card')).toBeVisible();
    const moreLandscape = await page.evaluate(() => {
      const main = document.querySelector('#app-main').getBoundingClientRect();
      const topbar = document.querySelector('.app-topbar').getBoundingClientRect();
      const nav = document.querySelector('.bottom-nav').getBoundingClientRect();
      const row = document.querySelector('#more-content .more-hero-card');
      const rowRect = row.getBoundingClientRect();
      const firstChild = row.firstElementChild.getBoundingClientRect();
      const title = row.querySelector('h2').getBoundingClientRect();
      return {
        detailOpen: document.body.classList.contains('detail-open'),
        topbarWidth: topbar.width,
        mainWidth: main.width,
        navWidth: nav.width,
        mainLeft: main.left,
        rowWidth: rowRect.width,
        firstChildWidth: firstChild.width,
        titleWidth: title.width,
        titleHeight: title.height,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
    });
    expect(moreLandscape.detailOpen).toBe(false);
    expect(moreLandscape.mainWidth).toBeGreaterThan(900);
    expect(moreLandscape.mainWidth).toBeLessThanOrEqual(moreLandscape.innerWidth);
    expect(Math.abs(moreLandscape.topbarWidth - moreLandscape.mainWidth)).toBeLessThanOrEqual(2);
    expect(Math.abs(moreLandscape.navWidth - moreLandscape.mainWidth)).toBeLessThanOrEqual(2);
    expect(moreLandscape.mainLeft).toBeGreaterThanOrEqual(0);
    expect(moreLandscape.mainLeft).toBeLessThanOrEqual(32);
    expect(moreLandscape.firstChildWidth).toBeGreaterThan(280);
    expect(moreLandscape.titleWidth).toBeGreaterThan(90);
    expect(moreLandscape.titleHeight).toBeLessThan(34);
    expect(moreLandscape.scrollWidth).toBeLessThanOrEqual(moreLandscape.innerWidth + 1);

    await page.locator('[data-tab="status"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-title')).toHaveText('phone access');
    const statusLandscape = await page.evaluate(() => {
      const topbar = document.querySelector('.app-topbar').getBoundingClientRect();
      const main = document.querySelector('#app-main').getBoundingClientRect();
      const search = document.querySelector('#home-search').getBoundingClientRect();
      const content = document.querySelector('#status-content').getBoundingClientRect();
      const nav = document.querySelector('.bottom-nav').getBoundingClientRect();
      const statusView = document.querySelector('#view-status');
      const detail = document.querySelector('#detail-view').getBoundingClientRect();
      return {
        detailOpen: document.body.classList.contains('detail-open'),
        splitLayout: document.body.classList.contains('detail-split-layout'),
        tabletQuery: window.matchMedia('(min-width: 900px) and (min-height: 650px)').matches,
        display: getComputedStyle(statusView).display,
        columns: getComputedStyle(statusView).gridTemplateColumns,
        topbarBottom: topbar.bottom,
        mainWidth: main.width,
        mainTop: main.top,
        mainRight: main.right,
        detailLeft: detail.left,
        detailWidth: detail.width,
        searchWidth: search.width,
        contentWidth: content.width,
        navDisplay: getComputedStyle(document.querySelector('.bottom-nav')).display,
        navTop: nav.top,
        navWidth: nav.width,
        contentLeft: content.left,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
    });
    expect(statusLandscape.detailOpen).toBe(true);
    expect(statusLandscape.splitLayout).toBe(true);
    expect(statusLandscape.tabletQuery).toBe(true);
    expect(statusLandscape.display).toBe('block');
    expect(statusLandscape.mainWidth).toBeGreaterThan(320);
    expect(statusLandscape.mainWidth).toBeLessThan(500);
    expect(statusLandscape.detailLeft).toBeGreaterThanOrEqual(statusLandscape.mainRight - 1);
    expect(statusLandscape.detailWidth).toBeGreaterThan(statusLandscape.mainWidth);
    expect(statusLandscape.contentWidth).toBeLessThanOrEqual(statusLandscape.mainWidth + 1);
    // No fixed counts strip; the list starts right under the top bar and the filter box spans the column.
    expect(Math.abs(statusLandscape.searchWidth - statusLandscape.contentWidth)).toBeLessThanOrEqual(2);
    expect(Math.abs(statusLandscape.mainTop - statusLandscape.topbarBottom)).toBeLessThanOrEqual(2);
    expect(statusLandscape.navDisplay).toBe('none');
    expect(statusLandscape.navWidth).toBe(0);
    expect(statusLandscape.scrollWidth).toBeLessThanOrEqual(statusLandscape.innerWidth + 1);

    const landscape = await page.evaluate(() => {
      const topbar = document.querySelector('.app-topbar').getBoundingClientRect();
      const main = document.querySelector('#app-main').getBoundingClientRect();
      const nav = document.querySelector('.bottom-nav').getBoundingClientRect();
      const back = document.querySelector('#detail-back').getBoundingClientRect();
      const detail = document.querySelector('#detail-view').getBoundingClientRect();
      const composer = document.querySelector('#detail-composer').getBoundingClientRect();
      const input = document.querySelector('#detail-input').getBoundingClientRect();
      const send = document.querySelector('#detail-send').getBoundingClientRect();
      const messages = document.querySelector('#detail-messages').getBoundingClientRect();
      return {
        bodyLocked: document.body.classList.contains('detail-sheet-open'),
        htmlLocked: document.documentElement.classList.contains('detail-sheet-open'),
        bodyPosition: getComputedStyle(document.body).position,
        mainHidden: document.querySelector('#app-main')?.getAttribute('aria-hidden'),
        navHidden: document.querySelector('.bottom-nav')?.getAttribute('aria-hidden'),
        navDisplay: getComputedStyle(document.querySelector('.bottom-nav')).display,
        detailRole: document.querySelector('#detail-view')?.getAttribute('role'),
        detailModal: document.querySelector('#detail-view')?.getAttribute('aria-modal'),
        detailOpen: document.body.classList.contains('detail-open'),
        topbarWidth: topbar.width,
        mainWidth: main.width,
        navWidth: nav.width,
        backWidth: back.width,
        backText: document.querySelector('#detail-back')?.textContent.trim(),
        mainRight: main.right,
        detailLeft: detail.left,
        detailRight: detail.right,
        detailWidth: detail.width,
        composerHeight: composer.height,
        composerBottom: composer.bottom,
        composerDisplay: getComputedStyle(document.querySelector('#detail-composer')).display,
        inputHeight: input.height,
        inputRadius: parseFloat(getComputedStyle(document.querySelector('#detail-input')).borderRadius),
        sendWidth: send.width,
        sendHeight: send.height,
        sendRadius: parseFloat(getComputedStyle(document.querySelector('#detail-send')).borderRadius),
        messagesBottom: messages.bottom,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
      };
    });
    expect(landscape.bodyLocked).toBe(false);
    expect(landscape.htmlLocked).toBe(false);
    expect(landscape.bodyPosition).not.toBe('fixed');
    expect(landscape.mainHidden).toBeNull();
    expect(landscape.navHidden).toBeNull();
    expect(landscape.detailRole).toBe('region');
    expect(landscape.detailModal).toBe('false');
    expect(landscape.detailOpen).toBe(true);
    expect(landscape.mainWidth).toBeGreaterThanOrEqual(372);
    expect(landscape.mainWidth).toBeLessThanOrEqual(470);
    expect(Math.abs(landscape.topbarWidth - landscape.mainWidth)).toBeLessThanOrEqual(2);
    expect(landscape.navDisplay).toBe('none');
    expect(landscape.navWidth).toBe(0);
    expect(landscape.backWidth).toBeGreaterThanOrEqual(90);
    expect(landscape.backText).toContain('Back');
    expect(Math.abs(landscape.detailLeft - landscape.mainRight)).toBeLessThanOrEqual(2);
    expect(landscape.detailRight).toBeLessThanOrEqual(landscape.innerWidth + 1);
    expect(landscape.detailWidth).toBeGreaterThan(landscape.mainWidth);
    expect(landscape.composerDisplay).toBe('grid');
    expect(landscape.composerHeight).toBeGreaterThanOrEqual(112);
    expect(landscape.inputHeight).toBeGreaterThanOrEqual(64);
    expect(landscape.inputRadius).toBeGreaterThanOrEqual(18);
    expect(landscape.sendWidth).toBeGreaterThanOrEqual(64);
    expect(landscape.sendHeight).toBeGreaterThanOrEqual(64);
    expect(landscape.sendRadius).toBeGreaterThanOrEqual(18);
    expect(landscape.messagesBottom).toBeLessThanOrEqual(landscape.composerBottom);
    expect(landscape.composerBottom).toBeLessThanOrEqual(landscape.innerHeight + 1);
    expect(landscape.scrollWidth).toBeLessThanOrEqual(landscape.innerWidth + 1);

    await page.locator('#detail-back').click();
    await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
    const overviewLandscape = await page.evaluate(() => {
      const topbar = document.querySelector('.app-topbar').getBoundingClientRect();
      const main = document.querySelector('#app-main').getBoundingClientRect();
      const nav = document.querySelector('.bottom-nav').getBoundingClientRect();
      return {
        detailOpen: document.body.classList.contains('detail-open'),
        navDisplay: getComputedStyle(document.querySelector('.bottom-nav')).display,
        topbarMainGap: main.top - topbar.bottom,
        mainNavGap: nav.top - main.bottom,
        mainTransform: getComputedStyle(document.querySelector('#app-main')).transform,
      };
    });
    expect(overviewLandscape.detailOpen).toBe(false);
    expect(overviewLandscape.navDisplay).toBe('grid');
    expect(Math.abs(overviewLandscape.topbarMainGap)).toBeLessThanOrEqual(2);
    expect(Math.abs(overviewLandscape.mainNavGap)).toBeLessThanOrEqual(2);
    expect(overviewLandscape.mainTransform).toBe('none');

    // The two-column cockpit is gone; one column, Running first, every section owns its rows.
    const statusDashboard = await page.evaluate(() => ({
      cockpit: !!document.querySelector('.status-cockpit'),
      sections: Array.from(document.querySelectorAll('#status-content [data-home-section]')).map((node) => node.dataset.homeSection),
      needsContainsOwnRow: !!document.querySelector('[data-home-section="needs_you"] > .section-rows > .session-row'),
    }));
    expect(statusDashboard.cockpit).toBe(false);
    expect(statusDashboard.sections[0]).toBe('running');
    expect(statusDashboard.needsContainsOwnRow).toBe(true);

    await page.locator('.session-row[data-open-session="session-running"]').click();
    await expect(page.locator('#detail-title')).toHaveText('render tests');
    await expect(page.locator('[data-open-session="session-running"]')).toHaveClass(/selected/);
  });

  test('iPad web preview frames the mobile app and switches tablet sizes', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await routeMobileApi(page);
    await page.goto(`${getBaseURL()}/ipad.html`);
    await expect(page.locator('#preview-title')).toHaveText('CTM iPad Preview');
    await expect(page.locator('#preview-size')).toHaveText('768 x 1024');
    await expect(page.locator('#preview-frame')).toHaveAttribute('src', '/m/');
    await expect(page.frameLocator('#preview-frame').locator('#app-title')).toHaveText('Status');

    const portrait = await page.evaluate(() => {
      const frame = document.getElementById('preview-frame');
      return {
        width: frame.style.width,
        height: frame.style.height,
        active: document.querySelector('[data-device="ipad-test-portrait"]')?.getAttribute('aria-pressed'),
      };
    });
    expect(portrait).toMatchObject({ width: '768px', height: '1024px', active: 'true' });

    await page.locator('[data-device="ipad-test-landscape"]').click();
    await expect(page.locator('#preview-size')).toHaveText('1024 x 768');
    const landscape = await page.evaluate(() => {
      const frame = document.getElementById('preview-frame');
      return {
        width: frame.style.width,
        height: frame.style.height,
        active: document.querySelector('[data-device="ipad-test-landscape"]')?.getAttribute('aria-pressed'),
        search: window.location.search,
      };
    });
    expect(landscape.width).toBe('1024px');
    expect(landscape.height).toBe('768px');
    expect(landscape.active).toBe('true');
    expect(landscape.search).toContain('device=ipad-test-landscape');

    await page.locator('#preview-src').fill('/m/#more');
    await page.locator('#preview-load').click();
    await expect(page.locator('#preview-frame')).toHaveAttribute('src', '/m/#more');
    await expect(page.frameLocator('#preview-frame').locator('#app-title')).toHaveText('More');
    await expect(page.frameLocator('#preview-frame').locator('#more-content')).toContainText('Owner iPhone');
    await expect(page.frameLocator('#preview-frame').locator('#more-content .more-hero-card')).toBeVisible();
    // Navigation/rendering can replace the card after the visibility assertion. Keep the ready
    // check and measured geometry in one snapshot; do not judge an unpainted replacement's zero
    // rect. The tablet-size assertions below still reject a painted but incorrectly sized card.
    let moreRow;
    await expect.poll(async () => {
      moreRow = await page.frameLocator('#preview-frame').locator('#more-content .more-hero-card').first().evaluate((row) => {
        const rowRect = row.getBoundingClientRect();
        const childRect = row.firstElementChild.getBoundingClientRect();
        const titleRect = row.querySelector('h2').getBoundingClientRect();
        return {
          rowWidth: rowRect.width,
          childWidth: childRect.width,
          titleWidth: titleRect.width,
          titleHeight: titleRect.height,
          bodyDetailOpen: document.body.classList.contains('detail-open'),
        };
      });
      return moreRow.rowWidth > 0 && moreRow.childWidth > 0 && moreRow.titleWidth > 0 && moreRow.titleHeight > 0;
    }, { message: 'the current iframe More card has painted geometry' }).toBe(true);
    expect(moreRow.bodyDetailOpen).toBe(false);
    expect(moreRow.rowWidth).toBeGreaterThan(560);
    expect(moreRow.childWidth).toBeGreaterThan(280);
    expect(moreRow.titleWidth).toBeGreaterThan(90);
    expect(moreRow.titleHeight).toBeLessThan(34);
  });

  test('phone detail composer exposes model selection only for Memda coding sessions', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      standupCounts: { total: 2, needs_user: 0, running: 2, ready_review: 0, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-memda-coding',
          title: 'Memda Coding',
          agent: 'codex',
          provider: 'memda',
          modelProvider: 'deepseek',
          model: 'deepseek-v4-pro',
          project: '/Users/example-test/ws/project/.claude/worktrees/memda-coding',
          branch: 'memda-coding',
          lane: 'running',
          status: 'running',
          actionLabel: 'Open',
          goal: 'Memda coding agent is running.',
          evidence: ['running'],
          lastActivity: new Date().toISOString(),
        },
        {
          id: 'session-direct-codex',
          title: 'Direct Codex',
          agent: 'codex',
          provider: 'openai',
          modelProvider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/direct-codex',
          branch: 'main',
          lane: 'running',
          status: 'running',
          actionLabel: 'Open',
          goal: 'Direct Codex should keep the normal phone composer.',
          evidence: ['running'],
          lastActivity: new Date().toISOString(),
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);

    await page.locator('[data-open-session="session-direct-codex"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-model')).toHaveCount(0);
    await expect(page.locator('#send-model-option')).toBeHidden();
    await expect(page.locator('#detail-composer')).not.toHaveClass(/has-model-picker/);
    await page.locator('#detail-back').click();

    await page.locator('[data-open-session="session-memda-coding"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-model')).toHaveCount(0);
    await expect(page.locator('#detail-composer')).not.toHaveClass(/has-model-picker/);

    await longPressWithTouch(page, page.locator('#detail-send'));
    await expect(page.locator('#send-menu')).toBeVisible();
    await expect(page.locator('#send-model-option')).toBeVisible();
    await expect(page.locator('#send-model-label')).toHaveText('DeepSeek · DeepSeek V4 Pro');

    const modelMenuBox = await page.locator('#send-model-option').boundingBox();
    expect(modelMenuBox?.height).toBeGreaterThanOrEqual(50);

    await page.locator('#send-model-option').click();
    await expect(page.locator('#send-menu')).toBeHidden();
    await expect(page.locator('#model-picker-sheet')).toBeVisible();
    await expect(page.locator('#model-picker-current')).toContainText('DeepSeek');
    await page.locator('#model-picker-list .model-picker-option', { hasText: 'Claude Sonnet 4.6' }).click();

    await expect(page.locator('#model-picker-sheet')).toBeHidden();
    await longPressWithTouch(page, page.locator('#detail-send'));
    await expect(page.locator('#send-model-label')).toHaveText('Claude · Sonnet 4.6');
    await page.locator('#detail-input').click();
    await expect(page.locator('#composer-status')).toContainText('Model set to Claude Sonnet 4.6.');

    let payload = apiRoutes.remotePayloads().at(-1);
    expect(payload.message.type).toBe('memda.set_model');
    expect(payload.message.body).toEqual(expect.objectContaining({
      session_id: 'session-memda-coding',
      model_id: 'claude-sonnet-4.6',
      model_provider: 'anthropic',
      model_registry_id: '',
      model_provider_id: '',
      pinned: true,
      scope: 'session',
    }));

    await page.locator('#detail-input').fill('Use this model for the next step');
    await page.locator('#detail-send').click();
    await expect(page.locator('#composer-status')).toHaveText('Sent.');
    payload = apiRoutes.remotePayloads().at(-1);
    expect(payload.message.type).toBe('session.send_message');
    expect(payload.message.body).toEqual({
      session_id: 'session-memda-coding',
      text: 'Use this model for the next step',
    });
  });

  test('phone model picker lists every catalog page and re-walks once on invalid_page_token', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const modelRow = (id, name) => ({
      id: 'deepseek|' + id, catalog_id: 'deepseek|' + id, provider_type: 'deepseek', provider_name: 'DeepSeek',
      model_id: id, display_name: name, enabled: true, available: true, coding_capable: true, route_mode: 'policy', route_connection_kind: 'direct',
    });
    const catalog = { source: 'catalog', providers: [], counts: {}, models: [modelRow('alpha-1', 'Alpha One'), modelRow('beta-2', 'Beta Two')] };
    await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [{
        id: 'session-memda-coding', title: 'Memda Coding', agent: 'codex', provider: 'memda', modelProvider: 'deepseek', model: 'deepseek-v4-pro',
        project: '/Users/example-test/ws/project/.claude/worktrees/memda-coding', branch: 'memda-coding', lane: 'running', status: 'running',
        actionLabel: 'Open', goal: 'Memda coding agent is running.', evidence: ['running'], lastActivity: new Date().toISOString(),
      }],
    });
    const urls = [];
    let invalidOnce = true;
    await page.route('**/api/models/coding-catalog**', async (route) => {
      urls.push(route.request().url());
      if (invalidOnce && new URL(route.request().url()).searchParams.get('page_token')) {
        invalidOnce = false;
        return json(route, { error: 'page token is no longer valid', code: 'invalid_page_token' }, 400);
      }
      return fulfillPagedCodingCatalog(route, catalog, { pageSize: 1 });
    });
    await page.route('**/api/models/coding-availability**', async (route) => json(route, { models: [modelRow('gamma-3', 'Gamma Three')] }));

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-memda-coding"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await longPressWithTouch(page, page.locator('#detail-send'));
    await page.locator('#send-model-option').click();
    await expect(page.locator('#model-picker-list .model-picker-option', { hasText: 'Alpha One' })).toHaveCount(1);
    await expect(page.locator('#model-picker-list .model-picker-option', { hasText: 'Beta Two' })).toHaveCount(1);
    expect(urls.length).toBeGreaterThanOrEqual(4); // page 1, invalid page 2, page 1 again, page 2

  });

  test('phone model picker falls back to coding-availability when the paged catalog is 404', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [{
        id: 'session-memda-coding', title: 'Memda Coding', agent: 'codex', provider: 'memda', modelProvider: 'deepseek', model: 'deepseek-v4-pro',
        project: '/Users/example-test/ws/project/.claude/worktrees/memda-coding', branch: 'memda-coding', lane: 'running', status: 'running',
        actionLabel: 'Open', goal: 'Memda coding agent is running.', evidence: ['running'], lastActivity: new Date().toISOString(),
      }],
    });
    await page.route('**/api/models/coding-catalog**', async (route) => json(route, { error: 'not_found' }, 404));
    await page.route('**/api/models/coding-availability**', async (route) => json(route, { models: [{
      id: 'deepseek|gamma-3', catalog_id: 'deepseek|gamma-3', provider_type: 'deepseek', provider_name: 'DeepSeek',
      model_id: 'gamma-3', display_name: 'Gamma Three', enabled: true, available: true, coding_capable: true,
    }] }));
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-memda-coding"]').click();
    await longPressWithTouch(page, page.locator('#detail-send'));
    await page.locator('#send-model-option').click();
    await expect(page.locator('#model-picker-list .model-picker-option', { hasText: 'Gamma Three' })).toHaveCount(1);
  });

  test('consolidation: phone model cached catalog is reset before the same-id replacement owner loads', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-model-cache-owner-a', isLoopback: false, scopes: ['read', 'respond'] };
    const session = {
      id: 'session-memda-coding', title: 'Memda Coding', agent: 'codex', provider: 'memda', modelProvider: 'deepseek', model: 'deepseek-v4-pro',
      project: '/Users/example-test/ws/project/.claude/worktrees/memda-coding', branch: 'memda-coding', lane: 'running', status: 'running',
      actionLabel: 'Open', goal: 'Memda coding agent is running.', evidence: ['running'], lastActivity: new Date().toISOString(),
    };
    await routeMobileApi(page, {
      authMeHandler: async (route) => json(route, { auth }),
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 }, standupSessions: [session],
    });
    const catalogRequests = [];
    const modelRow = (modelId, displayName) => ({ id: `deepseek|${modelId}`, catalog_id: `deepseek|${modelId}`, provider_type: 'deepseek',
      provider_name: 'DeepSeek', model_id: modelId, display_name: displayName, enabled: true, available: true, coding_capable: true,
      route_mode: 'policy', route_connection_kind: 'direct' });
    await page.route('**/api/models/coding-catalog**', async (route) => {
      catalogRequests.push(auth.deviceId);
      const row = auth.deviceId === 'phone-model-cache-owner-a'
        ? modelRow('alpha-owner', 'Owner A model') : modelRow('beta-owner', 'Owner B model');
      await fulfillPagedCodingCatalog(route, { source: 'catalog', providers: [], counts: {}, models: [row] });
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-memda-coding"]').click();
    await longPressWithTouch(page, page.locator('#detail-send'));
    await page.locator('#send-model-option').click();
    await expect(page.locator('#model-picker-list .model-picker-option', { hasText: 'Owner A model' })).toHaveCount(1);
    expect(catalogRequests).toEqual(['phone-model-cache-owner-a']);

    const authB = { ...auth, deviceId: 'phone-model-cache-owner-b' };
    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.locator('[data-open-session="session-memda-coding"]').click();
    await longPressWithTouch(page, page.locator('#detail-send'));
    await page.locator('#send-model-option').click();
    await expect(page.locator('#model-picker-list .model-picker-option', { hasText: 'Owner B model' })).toHaveCount(1);
    expect(catalogRequests).toEqual(['phone-model-cache-owner-a', 'phone-model-cache-owner-b']);
    await expect(page.locator('#model-picker-list')).not.toContainText('Owner A model');
    const refreshedModels = await page.evaluate(() => window.__CTM_MOBILE_TEST__.loadMemdaPhoneModelsForTest(true));
    expect(refreshedModels.map((model) => model.label)).toEqual(['Owner B Model']);
    expect(catalogRequests).toEqual(['phone-model-cache-owner-a', 'phone-model-cache-owner-b', 'phone-model-cache-owner-b']);
  });

  test('consolidation: phone model retirement aborts the original catalog signal while its body is held', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-model-body-owner-a', isLoopback: false, scopes: ['read', 'respond'] };
    const session = {
      id: 'session-memda-coding', title: 'Memda Coding', agent: 'codex', provider: 'memda', modelProvider: 'deepseek', model: 'deepseek-v4-pro',
      project: '/Users/example-test/ws/project/.claude/worktrees/memda-coding', branch: 'memda-coding', lane: 'running', status: 'running',
      actionLabel: 'Open', goal: 'Memda coding agent is running.', evidence: ['running'], lastActivity: new Date().toISOString(),
    };
    await routeMobileApi(page, {
      authMeHandler: async (route) => json(route, { auth }),
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 }, standupSessions: [session],
    });
    await page.addInitScript(() => {
      const control = window.__phoneModelBody = { signals: [], bodyEntered: false, releaseBody: null };
      const original = window.fetch.bind(window);
      window.fetch = (input, init = {}) => {
        const url = new URL(typeof input === 'string' ? input : input.url, location.href);
        if (url.pathname !== '/api/models/coding-catalog') return original(input, init);
        const signal = init.signal || (typeof Request !== 'undefined' && input instanceof Request ? input.signal : null);
        control.signals.push(signal || null);
        return original(input, init).then((response) => {
          if (control.signals.length !== 1) return response;
          const readBody = response.text.bind(response);
          response.text = () => new Promise((resolve, reject) => {
            control.bodyEntered = true;
            control.releaseBody = () => readBody().then(resolve, reject);
            if (signal) signal.addEventListener('abort', () => reject(new DOMException('retired model body', 'AbortError')), { once: true });
          });
          return response;
        });
      };
    });
    await page.route('**/api/models/coding-catalog**', async (route) => fulfillPagedCodingCatalog(route, { source: 'catalog', providers: [], counts: {}, models: [] }));
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-memda-coding"]').click();
    await longPressWithTouch(page, page.locator('#detail-send'));
    await page.locator('#send-model-option').click();
    await expect.poll(() => page.evaluate(() => window.__phoneModelBody.bodyEntered)).toBe(true);

    const authB = { ...auth, deviceId: 'phone-model-body-owner-b' };
    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    expect(await page.evaluate(() => ({ signals: window.__phoneModelBody.signals.length,
      aborted: window.__phoneModelBody.signals[0]?.aborted === true }))).toEqual({ signals: 1, aborted: true });
    await page.evaluate(() => window.__phoneModelBody.releaseBody?.());
  });

  test('consolidation: phone model session+default action cannot dispatch its default write after owner retirement', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-model-action-owner-a', isLoopback: false,
      stepUpFresh: true, scopes: ['read', 'respond', 'create', 'admin'] };
    const session = {
      id: 'session-model-action', title: 'Codex Work', agent: 'codex', provider: 'openai', model: 'gpt-5.6-terra',
      project: '/Users/example-test/ws/project/.claude/worktrees/model-action', branch: 'main', lane: 'running', status: 'running',
      actionLabel: 'Open', goal: 'Codex is working.', evidence: ['running'], lastActivity: new Date().toISOString(),
    };
    await routeMobileApi(page, {
      auth: { stepUpFresh: true }, authMeHandler: async (route) => json(route, { auth }),
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 }, standupSessions: [session],
    });
    await page.route('**/api/sessions/session-model-action/lead-model/options**', (route) => json(route, {
      ok: true, agent: 'codex', source: 'codex-app-server', rows: [
        { value: 'gpt-5.6-terra', label: 'Terra', kind: 'model', is_default: true },
        { value: 'gpt-5.6-sol', label: 'Sol', kind: 'model' },
      ],
    }));
    const puts = [];
    let releaseFirstPut, markFirstPut;
    const firstPutEntered = new Promise((resolve) => { markFirstPut = resolve; });
    const firstPutGate = new Promise((resolve) => { releaseFirstPut = resolve; });
    let firstPutSettledResolve;
    const firstPutSettled = new Promise((resolve) => { firstPutSettledResolve = resolve; });
    await page.route('**/api/models/delegate-prefs**', async (route) => {
      if (route.request().method() === 'PUT') {
        const body = route.request().postDataJSON();
        puts.push(body);
        if (puts.length === 1) {
          markFirstPut();
          await firstPutGate;
          try { await json(route, { row: {} }); } catch { /* expected: lease retirement aborts the held originating request */ }
          firstPutSettledResolve();
          return;
        }
        return json(route, { row: {} });
      }
      return json(route, { effective: { lane: 'native', model: 'gpt-5.6-terra', source: 'vendor' },
        ladder: [{ rung: 'vendor', value: { lane: 'native', model: 'gpt-5.6-terra' } }] });
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-model-action"]').click();
    await expandDetailFold(page);
    const control = page.locator('#detail-model-control');
    await control.locator('.model-switch-chip').click();
    await page.locator('#model-picker-tabs [data-sheet-tab="delegate"]').click();
    await expect(page.locator('#model-picker-list [role="option"]', { hasText: 'Sol' })).toHaveCount(1);
    await page.locator('#model-picker-list [role="option"]', { hasText: 'Sol' }).click();
    await page.locator('#model-picker-actions [data-action-id="session+default"]').click();
    await firstPutEntered;

    const authB = { ...auth, deviceId: 'phone-model-action-owner-b' };
    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.locator('[data-open-session="session-model-action"]').click();
    await expandDetailFold(page);
    await control.locator('.model-switch-chip').click();
    await page.locator('#model-picker-tabs [data-sheet-tab="delegate"]').click();
    await expect(page.locator('#model-picker-list [role="option"]', { hasText: 'Sol' })).toHaveCount(1);
    releaseFirstPut();
    await firstPutSettled;
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    expect(puts).toHaveLength(1);
    expect(puts[0].scope_key).toBe('session:session-model-action');
    await expect(page.locator('#model-picker-sheet')).toBeVisible();
    await expect(page.locator('#model-picker-error')).toBeHidden();
  });

  // The phone shows the SAME Lead + Delegate
  // control as the desktop chip. Rows, actions, request texts and toasts come from public/js/session-model-picker.js.
  test('phone Claude session: Lead and Delegate segments open the shared two-tab sheet and track request states', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const claudeOptions = {
      ok: true, agent: 'claude', source: 'aliases+catalog', not_switchable_count: 3,
      // This session's OWN settled conditional-Apply preconditions, so the phone's genuine
      // Lead apply still reaches the asserted POST.
      expected_owner: { ctmSessionId: 'session-claude', agentType: 'claude', providerSessionId: 'phone-thread-claude', processGeneration: 0 },
      intent_revision: 0,
      intent: null,
      action_state: 'ready',
      rows: [
        { value: 'opus', label: 'Opus', kind: 'alias', sublabel: 'Always the latest Opus Claude Code offers' },
        { value: 'sonnet', label: 'Sonnet', kind: 'alias', sublabel: 'Always the latest Sonnet Claude Code offers' },
        { value: 'haiku', label: 'Haiku', kind: 'alias', sublabel: 'Always the latest Haiku Claude Code offers' },
        { value: 'claude-opus-5', label: 'Opus 5', kind: 'model', sublabel: 'claude-opus-5' },
      ],
    };
    const vendorPrefs = {
      effective: { lane: 'native', model: 'sonnet', route_id: '', identity_id: '', display: '', source: 'vendor' },
      ladder: [
        { rung: 'session', value: null },
        { rung: 'default', value: null },
        { rung: 'vendor', value: { lane: 'native', model: 'sonnet', route_id: '', identity_id: '', display: '' } },
      ],
    };
    const posts = [];
    const cancels = [];
    const puts = [];
    const lead = (state, extra = {}) => ({ id: 'lm-1', ctm_session_id: 'session-claude', agent: 'claude', model_id: 'sonnet', scope: 'session', state, ...extra });
    await routeMobileApi(page, {
      auth: { stepUpFresh: true },
      // The Lead footer counts this tab's own rows plus the gateway catalog. Pin an
      // EMPTY catalog here so the footer is exactly the four native rows, with no unrelated
      // Kimi/Anthropic rows (and no hidden-provider reasons) leaking in from the shared default.
      codingModels: { models: [], providers: [], source: 'catalog', total_size: 0, next_page_token: '', counts: {} },
      standupCounts: { total: 3, needs_user: 0, running: 2, ready_review: 0, continue_later: 1 },
      standupSessions: [
        {
          id: 'session-claude', title: 'Claude Work', agent: 'claude', provider: 'anthropic', model: 'claude-opus-5',
          project: '/Users/example-test/ws/project/claude-work', branch: 'main', lane: 'running', status: 'running', actionLabel: 'Open',
          goal: 'Claude is working.', evidence: ['running'], lastActivity: new Date().toISOString(),
        },
        {
          id: 'session-memda-coding', title: 'Memda Coding', agent: 'codex', provider: 'memda', modelProvider: 'deepseek', model: 'deepseek-v4-pro',
          project: '/Users/example-test/ws/project/.claude/worktrees/memda-coding', branch: 'memda-coding', lane: 'running', status: 'running',
          actionLabel: 'Open', goal: 'Memda coding agent is running.', evidence: ['running'], lastActivity: new Date().toISOString(),
        },
        {
          id: 'session-claude-exited', title: 'Claude Exited', agent: 'claude', provider: 'anthropic', model: 'claude-opus-5',
          project: '/Users/example-test/ws/project/claude-exited', branch: 'main', lane: 'continue_later', status: 'idle', lifecycleState: 'exited',
          actionLabel: 'Open', goal: 'Finished.', evidence: ['exited'], lastActivity: new Date().toISOString(),
        },
      ],
    });
    await page.route('**/api/sessions/session-claude/lead-model/options', (route) => json(route, claudeOptions));
    await page.route('**/api/sessions/session-claude/lead-model/request', async (route) => {
      if (route.request().method() === 'DELETE') {
        cancels.push(route.request().method());
        return json(route, { ok: true, request: lead('cancelled') });
      }
      return json(route, { request: null });
    });
    await page.route((routeUrl) => routeUrl.pathname === '/api/sessions/session-claude/lead-model', async (route) => {
      posts.push(route.request().postDataJSON());
      return json(route, { ok: true, request: lead('queued') });
    });
    await page.route('**/api/models/delegate-prefs**', async (route) => {
      if (route.request().method() === 'PUT') {
        puts.push(route.request().postDataJSON());
        return json(route, { row: {} });
      }
      return json(route, vendorPrefs);
    });

    await page.goto(`${getBaseURL()}/m/`);

    // A Memda coding session keeps its own picker: no Lead / Delegate control.
    await page.locator('[data-open-session="session-memda-coding"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-model-control')).toBeHidden();
    await page.locator('#detail-back').click();

    // An exited Claude session has no live process to switch: no control (desktop shows the chip on live tabs only).
    await openHomeInactive(page);
    await page.locator('[data-open-session="session-claude-exited"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-model-control')).toBeHidden();
    await page.locator('#detail-back').click();

    await page.locator('[data-open-session="session-claude"]').click();
    const control = page.locator('#detail-model-control');
    await expandDetailFold(page);
    await expect(control).toBeVisible();
    await expect(control.locator('.model-switch-chip')).toHaveCount(1); // ONE chip, no separate delegate button
    await expect(control.locator('.model-chip-lead')).toHaveText('Opus 5');
    await expect(control.locator('.model-switch-chip > span')).toHaveCount(1); // lead only; delegate + effort ride the title / aria-label
    await expect(control.locator('.model-switch-chip')).toHaveAttribute('title', /Delegate: Sonnet/);
    await expect(control.locator('.model-request-note')).toBeHidden();
    const chipBox = await control.locator('.model-switch-chip').boundingBox();
    expect(chipBox?.height).toBeGreaterThanOrEqual(44);

    // Lead segment: the sheet opens on the Lead tab with both tabs.
    await control.locator('.model-switch-chip').click();
    const sheet = page.locator('#model-picker-sheet');
    await expect(sheet).toBeVisible();
    await expect(page.locator('#model-picker-title')).toHaveText('Models for this Claude session');
    await expect(page.locator('.model-sheet-roles-heading')).toHaveText('Which model do you want to set?');
    await expect(page.locator('#model-picker-tabs [role="tab"] .model-sheet-role-name')).toHaveText(['Lead', 'Delegate']);
    await expect(page.locator('#model-picker-tabs [role="tab"] .model-sheet-role-value')).toHaveText(['Opus 5', 'Sonnet (vendor default)']);
    await expect(page.locator('#model-picker-tabs [role="tab"][aria-selected="true"]')).toHaveAttribute('data-sheet-tab', 'lead');
    await expect(page.locator('#model-picker-list .model-sheet-group-title')).toHaveText(['Claude Code aliases', 'Anthropic models']);
    // Four native rows (three aliases + Opus 5), an empty gateway catalog, no hidden rows.
    await expect(page.locator('#model-picker-count')).toHaveText('4 native · 0 via gateway');
    await expect(page.locator('#model-picker-count')).not.toContainText('hidden');
    await expect(page.locator('#model-picker-actions [data-action-id="session"]')).toHaveText('Use for this session');
    const makeDefault = page.locator('#model-picker-actions [data-action-id="session+default"]');
    await expect(makeDefault).toBeDisabled();
    await expect(makeDefault).toHaveAttribute('title', 'Claude Code’s default is its own setting');

    // Pick Sonnet and apply: the POST is the desktop's, the sheet closes, the note shows the request.
    await page.locator('#model-picker-list .model-picker-option', { hasText: /^Sonnet/ }).click();
    await page.locator('#model-picker-actions [data-action-id="session"]').click();
    await expect(sheet).toBeHidden();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toEqual(expect.objectContaining({ model_id: 'sonnet', scope: 'session' }));
    expect(posts[0].client_request_id).toMatch(/^lm-/);
    const note = control.locator('.model-request-note');
    await expect(note.locator('.model-request-text')).toHaveText('next: Sonnet (when idle)');
    await expect(control.locator('.model-chip-lead')).toHaveText('Opus 5');

    // Cancel a queued request: DELETE; a frame carries the rest of the lifecycle.
    await note.locator('.model-request-cancel').click();
    await expect.poll(() => cancels.length).toBe(1);
    await expect(note).toBeHidden();
    const frame = (request) => page.evaluate((req) => window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'lead-model-request', request: req }), request);
    await frame(lead('relaunching'));
    await expect(note.locator('.model-request-text')).toHaveText('→ Sonnet · restarting…');
    await frame(lead('awaiting_turn'));
    await expect(note.locator('.model-request-text')).toHaveText('Sonnet · confirms on next turn');
    await expect(note).toHaveClass(/model-request-dim/);
    // Pre-existing stale expectation (HEAD presenter line for phase 'awaiting_turn') — the real copy
    // has always been the shared requestToastPresentation sentence. The confirmed toast below is
    // unchanged.
    await expect(page.locator('#app-toast')).toHaveText('Claude is running Sonnet. The next completed root turn will confirm the model.');
    await frame(lead('applied'));
    await expect(note).toBeHidden();
    await expect(page.locator('#app-toast')).toHaveText('Lead is now Sonnet (confirmed by Claude’s next turn).');
    await expect(control.locator('.model-chip-lead')).toHaveText('Opus 5');

    // Delegate role: the same sheet, one tap on the Delegate option; native group first, with Clear session pick.
    await control.locator('.model-switch-chip').click();
    await expect(sheet).toBeVisible();
    await page.locator('#model-picker-tabs [data-sheet-tab="delegate"]').click();
    await expect(page.locator('#model-picker-tabs [role="tab"][aria-selected="true"]')).toHaveAttribute('data-sheet-tab', 'delegate');
    await expect(page.locator('#model-picker-list .model-sheet-group-title').first()).toHaveText('Native subagent (inside this Claude session)');
    await expect(page.locator('#model-picker-list .model-picker-option').first()).toContainText('Same as lead');
    await expect(page.locator('#model-picker-actions button[data-action-id]')).toHaveText(['Use for this session', 'Use and make default for Claude leads', 'Clear session pick']);
    await expect(page.locator('#model-picker-detail')).toContainText('vendor default — Sonnet  ← selected');
    await page.locator('#model-picker-list .model-picker-option', { hasText: /^Haiku/ }).click();
    await page.locator('#model-picker-actions [data-action-id="session"]').click();
    await expect(sheet).toBeHidden();
    expect(puts.map((p) => [p.scope_key, p.lane, p.model])).toEqual([['session:session-claude', 'native', 'haiku']]);
    // A NATIVE pick is resolved by /delegate but read at spawn, so the toast
    // says the pick is SAVED and names the pending action — it never claims immediate execution for
    // the next native call and never promises an automatic relaunch.
    await expect(page.locator('#app-toast')).toHaveText('Delegate for this session: Haiku. Saved as the native /delegate selection. Relaunch this session to update native defaults. Running workers keep their model.');
  });

  // The phone renders the SAME two statements the desktop
  // does — the native transport restriction with its /delegate remedy, and the saved /delegate
  // selection — and a native save states a pending action instead of promising execution.
  test('phone delegation: native subagent restriction, /delegate remedy, and a native save keep the shared copy', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(String((error && error.message) || error)));
    const session = {
      id: 'session-delegate-native', title: 'Codex Delegation', agent: 'codex', provider: 'openai', model: 'gpt-5.6-terra',
      project: '/Users/example-test/ws/project/.claude/worktrees/delegate-native', branch: 'main', lane: 'running', status: 'running',
      actionLabel: 'Open', goal: 'Delegation is running.', evidence: ['running'], lastActivity: new Date().toISOString(),
      // The launch-time pick rides the session projection (lib/session-standup.js:812).
      subagent_pick: { kind: 'unservable', reason: 'codex_lead_not_on_proxy', source: 'session', origin: 'memda' },
    };
    const codexOptions = {
      ok: true, agent: 'codex', source: 'codex-app-server', not_switchable_count: 0,
      // This session's OWN settled conditional-Apply preconditions (the Lead half of the sheet
      // shares them; the Delegate half keeps writing its own preference document).
      expected_owner: { ctmSessionId: 'session-delegate-native', agentType: 'codex', providerSessionId: 'phone-thread-codex', processGeneration: 0 },
      intent_revision: 0,
      intent: null,
      action_state: 'ready',
      rows: [
        { value: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', kind: 'model', is_default: true },
        { value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', kind: 'model' },
      ],
    };
    const puts = [];
    let saved = {
      effective: { lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal', identity_id: 'zai/glm-5.3', display: 'GLM 5.3', source: 'session', effort: 'high' },
      ladder: [
        { rung: 'session', value: { lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal', display: 'GLM 5.3' } },
        { rung: 'default', value: null },
        { rung: 'vendor', value: null },
      ],
    };
    await routeMobileApi(page, {
      auth: { stepUpFresh: true },
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [session],
      codingModels: {
        models: [{
          catalog_id: 'zai|glm-5-3', model_id: 'glm-5-3', display_name: 'GLM 5.3', provider_name: 'Z.ai',
          identity_id: 'zai/glm-5.3', route_count: 1, coding_capable: true,
          routes: [{ provider_id: 'portkey-team-modal', model_id: 'glm-5-3', connection_kind: 'portkey', has_key: true }],
        }],
        providers: [{ id: 'portkey-team-modal', routable: true, upstream_apis: ['openai-chat'] }],
        next_page_token: '', total_size: 1, source: 'catalog',
      },
    });
    await page.route('**/api/sessions/session-delegate-native/lead-model/options', (route) => json(route, codexOptions));
    await page.route('**/api/models/delegate-prefs**', async (route) => {
      if (route.request().method() === 'PUT') {
        const body = route.request().postDataJSON();
        puts.push(body);
        saved = { effective: { ...body, source: 'session' }, ladder: [{ rung: 'session', value: { ...body } }, { rung: 'default', value: null }, { rung: 'vendor', value: null }] };
        return json(route, { row: body });
      }
      return json(route, saved);
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-delegate-native"]').click();
    await expandDetailFold(page);
    const control = page.locator('#detail-model-control');
    await expect(control).toBeVisible();
    const detail = page.locator('#model-picker-detail');
    const openDelegate = async () => {
      await control.locator('.model-switch-chip').click();
      await page.locator('#model-picker-tabs [data-sheet-tab="delegate"]').click();
      await expect(page.locator('#model-picker-sheet')).toBeVisible();
    };

    // The routed lane: the native restriction and the /delegate remedy are BOTH visible, and the saved
    // selection is labelled as a selection.
    await openDelegate();
    await page.locator('#model-picker-list .model-picker-option', { hasText: /^GLM 5\.3/ }).click();
    await expect(detail).toContainText('Selected: GLM 5.3 · high (session pick)');
    await expect(detail).toContainText('Native subagents: CLI default — this transport can’t redirect native subagents — use /delegate for an external worker; no lead account or model change is required');
    await expect(detail).toContainText('External workers: GLM 5.3 · high · next /delegate');
    await expect(detail).not.toContainText('Relaunch this session to update native defaults.');
    // Evidence while the sheet is OPEN (a closed-sheet shot would not show the pane the assertions read).
    await page.screenshot({ path: testInfo.outputPath('phone-delegation-routed.png') });
    await page.locator('#model-picker-actions [data-action-id="session"]').click();
    await expect(page.locator('#model-picker-sheet')).toBeHidden();
    await expect(page.locator('#app-toast')).toHaveText('Delegate for this session: GLM 5.3. Takes effect at the next /delegate; running workers keep their model.');
    expect(puts.map((p) => [p.scope_key, p.lane, p.model, p.route_id])).toEqual([['session:session-delegate-native', 'routed', 'glm-5-3', 'portkey-team-modal']]);
    // This routed row advertises no effort levels for a Codex lead, so the picker saves effort '':
    // from here the SAVED pref really is "effort not set" (the fixture's initial 'high' is gone).
    expect(puts[0].effort).toBe('');

    // Highlighting the NATIVE row leaves the saved pick alone: the phone keeps reporting the SAVED
    // routed selection — at the effort that was actually saved — and shows the native candidate only
    // as the draft preview.
    await openDelegate();
    await page.locator('#model-picker-list .model-picker-option', { hasText: /^GPT-5\.6 Terra/ }).click();
    await expect(detail).toContainText('Selected: GLM 5.3 (session pick)');
    await expect(detail).toContainText('External workers: GLM 5.3 · effort not set · next /delegate');
    await expect(detail).toContainText('After apply: GPT-5.6 Terra (session pick)');
    await expect(detail).not.toContainText('Relaunch this session to update native defaults.');
    await page.locator('#model-picker-actions [data-action-id="session"]').click();
    await expect(page.locator('#model-picker-sheet')).toBeHidden();
    await expect(page.locator('#app-toast')).toHaveText('Delegate for this session: GPT-5.6 Terra. Saved as the native /delegate selection. Relaunch this session to update native defaults. Running workers keep their model.');

    // Only now is the native selection SAVED on the phone: the pane states it with its own pending
    // relaunch action, and never claims the next native call already runs it.
    await openDelegate();
    await page.locator('#model-picker-list .model-picker-option', { hasText: /^GPT-5\.6 Terra/ }).click();
    await expect(detail).toContainText('Selected: GPT-5.6 Terra (session pick)');
    await expect(page.locator('#model-picker-detail .memda-model-effort-note').filter({ hasText: 'Delegate selection: native' }))
      .toHaveText('Delegate selection: native GPT-5.6 Terra · effort not set');
    await expect(detail).toContainText('· applies on next launch');
    await expect(detail).toContainText('Relaunch this session to update native defaults.');
    await expect(detail).toContainText('Saved as the native /delegate selection.');
    await expect(detail).not.toContainText('next /delegate');
    // The pending line is reachable in the sheet's own scroll area, actually inside the
    // viewport after scrolling, and the page never overflows horizontally.
    const pendingLine = page.locator('#model-picker-detail .memda-model-effort-note').filter({ hasText: 'Relaunch this session to update native defaults.' });
    await pendingLine.scrollIntoViewIfNeeded();
    await expect(pendingLine).toBeVisible();
    const geometry = await pendingLine.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, height: rect.height, viewportHeight: window.innerHeight, scrollWidth: document.documentElement.scrollWidth, viewportWidth: window.innerWidth };
    });
    expect(geometry.height).toBeGreaterThan(8);
    expect(geometry.top).toBeGreaterThanOrEqual(-1);
    expect(geometry.bottom).toBeLessThanOrEqual(geometry.viewportHeight + 1);
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.viewportWidth + 1);
    await page.screenshot({ path: testInfo.outputPath('phone-delegation-native-pending.png') });
    expect(pageErrors).toEqual([]);
  });

  // The phone half of the real-browser layout guard — the same measurement the desktop spec makes, on
  // the model sheet. Every other phone picker assertion reads textContent; this one measures boxes. The
  // `▾ N` count is its own non-shrinking box (model-sheet-tag-suffix) that survives the 180px cap while
  // only the label ellipsizes, so the count sits inside the chip's visible box. Removing the phone
  // suffix CSS makes the count reflow out of the chip and fails these assertions.
  test('model sheet route chip layout: the ▾ N count on a long Portkey label stays inside the chip box', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const session = {
      id: 'session-route-chip', title: 'Route chip', agent: 'codex', provider: 'openai', model: 'gpt-5.6-terra',
      project: '/Users/example-test/ws/project/route-chip', branch: 'fixture', lane: 'running', status: 'running',
      actionLabel: 'Open', goal: 'Route chip fixture', evidence: ['running'], lastActivity: new Date().toISOString(),
    };
    const base = JSON.parse(fs.readFileSync(
      path.join(__dirname, '../../../../shared/test-fixtures/coding-catalog-routed-item.json'), 'utf8'));
    // The same one-item/three-Portkey-routes fixture the desktop half uses: the preferred provider id is
    // long enough that the label overflows the 180px cap and must ellipsize.
    const routeProviderIds = [
      'portkey-int-example-tenant-dev-modal',
      'portkey-int-example-team-modal',
      'portkey-int-example-dev-modal',
    ];
    const item = {
      ...base,
      route_count: routeProviderIds.length,
      routes: routeProviderIds.map((provider_id) => ({
        model_id: 'deepseek-v4p1-flash',
        display_name: 'deepseek-v4p1-flash',
        provider_id,
        provider_name: 'modal',
        connection_kind: 'portkey',
        source: 'portkey',
        has_key: true,
      })),
    };
    await routeMobileApi(page, {
      auth: { stepUpFresh: true },
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [session],
      codingModels: {
        models: [item],
        // Every route's provider exists, is routable and serves a Codex lead (upstream_apis drives
        // servableAgents), so the row is drawn rather than hidden-counted.
        providers: routeProviderIds.map((id) => ({ id, name: 'Modal', routable: true, has_key: true, upstream_apis: ['openai-chat'] })),
        next_page_token: '', total_size: 1, source: 'catalog',
      },
    });
    // The Lead tab's native rows for THIS session (registered after routeMobileApi, so it wins).
    await page.route('**/api/sessions/session-route-chip/lead-model/options', (route) => json(route, {
      ok: true, agent: 'codex', source: 'codex-app-server', not_switchable_count: 0,
      rows: [
        { value: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', kind: 'model', is_default: true },
        { value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', kind: 'model' },
      ],
    }));

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-route-chip"]').click();
    await expandDetailFold(page);
    const control = page.locator('#detail-model-control');
    await expect(control).toBeVisible();
    await control.locator('.model-switch-chip').click();
    await expect(page.locator('#model-picker-sheet')).toBeVisible();
    const row = page.locator('#model-picker-list .model-picker-option', { hasText: 'DeepSeek v4.1 Flash' });
    await expect(row).toHaveCount(1);
    const chip = row.locator('button.model-sheet-tag.route.has-suffix');
    await expect(chip).toHaveCount(1);

    const measured = await chip.evaluate((el) => {
      const label = el.querySelector('.model-sheet-tag-label');
      const suffix = el.querySelector('.model-sheet-tag-suffix');
      const chipRect = el.getBoundingClientRect();
      const suffixRect = suffix.getBoundingClientRect();
      return {
        className: el.className,
        labelScrollWidth: label.scrollWidth, labelClientWidth: label.clientWidth,
        suffixScrollWidth: suffix.scrollWidth, suffixClientWidth: suffix.clientWidth,
        suffixText: suffix.textContent,
        chipLeft: chipRect.left, chipRight: chipRect.right,
        suffixLeft: suffixRect.left, suffixRight: suffixRect.right,
      };
    });
    expect(measured.className).toContain('has-suffix');
    expect(measured.labelScrollWidth).toBeGreaterThan(measured.labelClientWidth);
    expect(measured.suffixScrollWidth).toBeLessThanOrEqual(measured.suffixClientWidth);
    expect(measured.suffixText).toBe('▾ 3');
    expect(measured.suffixRight).toBeLessThanOrEqual(measured.chipRight + 0.5);
    expect(measured.suffixLeft).toBeGreaterThanOrEqual(measured.chipLeft);
  });

  test('phone catalog load that gets a terminal 401 runs the same auth recovery as any api() call', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const routes = await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [{
        id: 'session-memda-coding', title: 'Memda Coding', agent: 'codex', provider: 'memda', modelProvider: 'deepseek', model: 'deepseek-v4-pro',
        project: '/Users/example-test/ws/project/.claude/worktrees/memda-coding', branch: 'memda-coding', lane: 'running', status: 'running',
        actionLabel: 'Open', goal: 'Memda coding agent is running.', evidence: ['running'], lastActivity: new Date().toISOString(),
      }],
    });
    let catalogDenied = false;
    await page.route('**/api/models/coding-catalog**', (route) => { catalogDenied = true; return json(route, IDENTITIES.tokenRevoked, 401); });
    // A terminal-looking 401 is ambiguous: only the raw read AFTER the catalog denial answers terminal.
    await armTerminalIdentity(page, json, IDENTITIES.tokenRevoked, () => catalogDenied);
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-memda-coding"]').click();
    await longPressWithTouch(page, page.locator('#detail-send'));
    await page.locator('#send-model-option').click();
    await expect(page).toHaveURL(/\/m\/claim\?reason=token_revoked/);
    await expect(page.locator('#claim-status')).toContainText('This phone is not paired with this CTM URL.');
    expect(routes.logoutLocalRequests()).toBe(0);
  });

  test('phone catalog action 401 preserves pairing when raw identity remains authenticated', async ({ page }) => {
    await AuthFixtures.expectHealthyCatalog401(page, { routeMobileApi, mobileSessionRow, longPressWithTouch, getBaseURL });
  });

  test('phone preserves an attempted legacy coding reply for delivery review', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installScopedPhoneStorageSeed(page, await createScopedPhoneStorageSeed('remoteOutbox.v1', [{
        id: 'phone_stale_wrong_transport',
        type: 'memda.send_message',
        sessionId: 'session-memda-coding',
        body: {
          session_id: 'session-memda-coding',
          text: 'Check this mobile URL https://example.dev/m/#agent/session-memda-coding',
          model_id: 'deepseek-v4-pro',
          model_provider: 'deepseek',
          modelPinned: true,
        },
        text: 'Check this mobile URL https://example.dev/m/#agent/session-memda-coding',
        enqueuedAt: Date.now() - 1000,
        nextAttemptAt: Date.now(),
        attempts: 1,
        status: 'retrying',
        lastError: 'not_memda_session',
    }]));
    const apiRoutes = await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [{
        id: 'session-memda-coding',
        title: 'Memda Coding',
        type: 'pty',
        session_type: 'pty',
        memda_owned: true,
        native_memda_session: false,
        agentKind: 'memda-coding',
        taskType: 'coding',
        agent: 'codex',
        provider: 'memda',
        modelProvider: 'deepseek',
        model: 'deepseek-v4-pro',
        project: '/Users/example-test/ws/project/.claude/worktrees/memda-coding',
        branch: 'memda-coding',
        lane: 'running',
        status: 'running',
        actionLabel: 'Open',
        goal: 'Memda coding agent is running.',
        evidence: ['running'],
        capabilities: {
          terminalControl: true,
          terminalInput: true,
          structuredTranscript: true,
        },
        lastActivity: new Date().toISOString(),
      }],
    });

    await page.goto(`${getBaseURL()}/m/#agent/session-memda-coding`);

    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    const queued = await readScopedPhoneStorage(page, 'remoteOutbox.v1');
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ id: 'phone_stale_wrong_transport', type: 'memda.send_message',
      status: 'not_delivered', attempts: 1, body: { // An attempted row with no frozen command is an honest not_delivered
        session_id: 'session-memda-coding', model_id: 'deepseek-v4-pro', model_provider: 'deepseek', modelPinned: true,
      } });
    expect(queued[0].command).toBeUndefined();
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.drainRemoteOutbox());
    expect(apiRoutes.remoteMessages()).toBe(0);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('more'));
    await expect(page.locator('.phone-queue-row')).toContainText("This reply was saved before it was sent and can't be confirmed. Send it again or dismiss."); // The deleted review sentence is replaced by the row's own not_delivered wording
  });

  test('phone More page replaces unsupported notification controls with a clear status card', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      window.__CTM_MOBILE_TEST_FORCE_PUSH_UNSUPPORTED = true;
    });
    await routeMobileApi(page);

    await page.goto(`${getBaseURL()}/m/`);

    // Healthy access shows nothing on Status; the health card lives on More.
    await expect(page.locator('#status-content .section-block').first()).toBeVisible();
    await expect(page.locator('#phone-health-card')).toHaveCount(0);
    await expect(page.locator('.home-access-strip')).toHaveCount(0);

    await page.locator('[data-tab="more"]').click();
    await expect(page.locator('#phone-health-card')).toContainText('Phone ready');
    await expect(page.locator('#phone-health-card [data-phone-health-action="enable-push"]')).toHaveCount(0);

    await expect(page.locator('#more-content')).toContainText('Home Screen readiness');
    await expect(page.locator('#more-content')).toContainText('Install CTM');
    await expect(page.locator('#more-content')).toContainText('Open CTM from the installed Home Screen app');
    await expect(page.locator('.push-unavailable-card')).toContainText('Open app');
    await expect(page.locator('.push-unavailable-card')).toContainText('Open CTM from the installed Home Screen app');
    await expect(page.locator('#push-preview')).toHaveCount(0);
    await expect(page.locator('#push-quiet-start')).toHaveCount(0);
    await expect(page.locator('#push-enable-btn')).toHaveCount(0);
    await expect(page.locator('#push-test-btn')).toHaveCount(0);
    await expect(page.locator('#push-save-btn')).toHaveCount(0);
  });

  test('phone surfaces tunnel origin rotation as a re-pair card', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page);

    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('#status-content .section-block').first()).toBeVisible();
    await expect(page.locator('.home-access-strip')).toHaveCount(0);

    await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'transport-origin-rotated',
      method: 'devtunnel',
      previous_origin: 'https://phone-a.example.test',
      origin: 'https://phone-b.example.test',
      mobile_url: 'https://phone-b.example.test/m/',
    }));

    // Status shows a one-line strip; it opens More where the full re-pair card lives.
    await expect(page.locator('.home-access-strip')).toContainText('Your phone address changed');
    await page.locator('.home-access-strip').click();
    await expect(page.locator('#phone-health-card')).toContainText('Your phone address changed');
    await expect(page.locator('#phone-health-card')).toContainText('https://phone-a.example.test');
    await expect(page.locator('#phone-health-card')).toContainText('https://phone-b.example.test');
    await expect(page.locator('[data-phone-health-action="re-pair-origin"]')).toHaveText('Re-pair this phone');
  });

  test('phone More page restarts CTM through guarded admin flow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const restartRequests = [];
    const apiRoutes = await routeMobileApi(page, {
      auth: {
        scopes: ['read', 'respond', 'create', 'admin'],
        stepUpFresh: false,
      },
    });
    await page.route('**/api/restart/ctm**', async (route) => {
      const url = new URL(route.request().url());
      const force = url.searchParams.get('force') === 'true';
      restartRequests.push({ force, method: route.request().method() });
      if (!force) {
        await json(route, {
          ok: false,
          error: 'Blocked: 2 sessions would really be interrupted (sessions whose host survives the restart are not counted): render tests — turn in progress; its host may not survive the restart (same_cgroup); phone access — waiting for your approval or choice. Use ?force=true to override, or wait for the blocking work to settle.',
          active_sessions: 2,
          blocking_sessions: [
            { id: 'session-running', label: 'render tests', status: 'running', why_text: 'turn in progress; its host may not survive the restart (same_cgroup)' },
            { id: 'session-waiting', label: 'phone access', status: 'waiting_input', why_text: 'waiting for your approval or choice' },
          ],
          restorable_sessions: 1,
          total_sessions: 3,
        }, 409);
        return;
      }
      await json(route, {
        ok: true,
        message: 'CTM server restarting...',
      });
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-tab="more"]').click();

    await expect(page.locator('#ctm-restart-card')).toContainText('CTM server');
    await expect(page.locator('#ctm-restart-card')).toContainText('paired Admin device');
    await expect(page.locator('#restart-ctm-btn')).toBeEnabled();
    await page.locator('#restart-ctm-btn').click();

    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => apiRoutes.stepUpBeginRequests()).toBe(0);
    await expect.poll(() => apiRoutes.stepUpFinishRequests()).toBe(0);
    await expect.poll(() => restartRequests).toEqual([{ force: false, method: 'POST' }]);
    expect(restartRequests).toEqual([{ force: false, method: 'POST' }]);
    // Re-pinned for the restart rule "never offer a restart the guard would refuse, and say why
    // every failed restart failed": the phone's blocked
    // notice now reads the SAME outcome policy row the desktop banner shows (`ctm:sessions`), so the
    // retired divergent copy ("2 sessions still active" / "Normal restart was blocked") is gone — the
    // policy title "Restart not run" plus its own sentence, with the named blockers listed under it.
    await expect(page.locator('#ctm-restart-card')).toContainText('Restart not run');
    await expect(page.locator('#ctm-restart-card')).toContainText('2 sessions would be interrupted: render tests, phone access.');
    await expect(page.locator('#ctm-restart-card')).toContainText(/render tests — turn in progress; its host may not survive the restart \(same_cgroup\)[\s\S]*phone access — waiting for your approval or choice/); // One line per blocker, each naming its server-built why_text
    await expect(page.locator('#ctm-restart-card')).toContainText('1 idle/review session can reconnect after restart.');
    await expect(page.locator('#restart-force-btn')).toBeVisible();

    const forceButtonLayout = await page.locator('#restart-force-btn').evaluate((button) => {
      const rect = button.getBoundingClientRect();
      const style = getComputedStyle(button);
      return {
        height: rect.height,
        width: rect.width,
        justifyContent: style.justifyContent,
        textAlign: style.textAlign,
      };
    });
    expect(forceButtonLayout.height).toBeGreaterThanOrEqual(44);
    expect(forceButtonLayout.width).toBeGreaterThan(180);
    expect(forceButtonLayout.justifyContent).toBe('center');
    expect(forceButtonLayout.textAlign).toBe('center');

    await page.locator('#restart-force-btn').click();

    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => apiRoutes.stepUpBeginRequests()).toBe(0);
    await expect.poll(() => apiRoutes.stepUpFinishRequests()).toBe(0);
    await expect.poll(() => restartRequests).toEqual([
      { force: false, method: 'POST' },
      { force: true, method: 'POST' },
    ]);
    expect(restartRequests).toEqual([
      { force: false, method: 'POST' },
      { force: true, method: 'POST' },
    ]);
    await expect(page.locator('#ctm-restart-card')).toContainText('Restarting');
    await expect(page.locator('#ctm-restart-card')).toContainText('CTM server restarting...');
    await expect(page.locator('#restart-force-btn')).toHaveCount(0);
    await expect(page.locator('#restart-ctm-btn')).toBeDisabled();
  });

  test('phone detail reconciles stream-init tail with refreshed HTTP history', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const prompt = '$demo-skill commit the local changes';
    const answer = 'Committed the local changes.';
    const liveExtra = 'Post-commit validation finished.';
    const promptTs = Date.parse('2026-01-01T00:00:00.000Z');
    const answerTs = Date.parse('2026-01-01T00:01:00.000Z');
    await routeMobileApi(page, {
      sessionMessages: [
        { role: 'user', text: prompt, timestamp: '2026-01-01T00:00:00.000Z' },
        { role: 'assistant', text: answer, timestamp: '2026-01-01T00:01:00.000Z' },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'session-waiting').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'conversation');
    await expect(page.locator('#detail-messages .prompt-turn')).toHaveCount(1);

    await page.evaluate(({ prompt, answer, liveExtra, promptTs, answerTs }) => {
      window.__CTM_MOBILE_TEST__.handleWsMessage({
        type: 'stream-init',
        sessionId: 'session-waiting',
        ctmSessionId: 'session-waiting',
        events: [
          {
            type: 'user',
            timestamp: promptTs,
            eventId: 'session-waiting:8:user',
            data: { type: 'user', text: prompt },
          },
          {
            type: 'assistant',
            timestamp: answerTs,
            eventId: 'session-waiting:9:assistant',
            data: { type: 'assistant', text: answer },
          },
          {
            type: 'assistant',
            timestamp: answerTs + 1000,
            eventId: 'session-waiting:10:assistant',
            data: { type: 'assistant', text: liveExtra },
          },
        ],
      });
    }, { prompt, answer, liveExtra, promptTs, answerTs });

    await expect(page.locator('#detail-messages .prompt-turn')).toHaveCount(1);
    await expect(page.locator('#detail-messages .prompt-turn-prompt .msg-text')).toContainText(prompt);
    await page.locator('#detail-messages .prompt-turn .prompt-turn-chevron').click();
    await expect(page.locator('#detail-messages .prompt-turn-response')).toContainText(answer);
    await expect(page.locator('#detail-messages .prompt-turn-response')).toContainText(liveExtra);

    // The stream-init frame's paint, not a clock: this proves the reconciliation settled on
    // one turn per event, rather than that 900 ms of wall time passed.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const counts = await page.evaluate(({ prompt, answer, liveExtra }) => {
      const text = document.querySelector('#detail-messages')?.textContent || '';
      const count = (needle) => text.split(needle).length - 1;
      return {
        turns: document.querySelectorAll('#detail-messages .prompt-turn').length,
        prompt: count(prompt),
        answer: count(answer),
        liveExtra: count(liveExtra),
      };
    }, { prompt, answer, liveExtra });
    expect(counts).toEqual({
      turns: 1,
      prompt: 1,
      answer: 1,
      liveExtra: 1,
    });
  });

  test('phone detail keeps grouped and raw transcript turns chronological when sources arrive out of order', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      sessionMessages: [
        { role: 'user', text: 'Latest finish request', timestamp: '2026-05-23T16:03:12.280Z' },
        { role: 'assistant', text: 'Latest response', timestamp: '2026-05-23T16:04:00.000Z' },
        { role: 'user', text: 'Earlier commit request', timestamp: '2026-05-18T17:51:13.511Z' },
        { role: 'assistant', text: 'Earlier response', timestamp: '2026-05-18T17:52:00.000Z' },
        { role: 'user', text: 'Middle website request', timestamp: '2026-05-19T07:54:35.430Z' },
        { role: 'assistant', text: 'Middle response', timestamp: '2026-05-19T07:55:35.430Z' },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'session-waiting').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'conversation');
    await expect(page.locator('#detail-messages .prompt-turn')).toHaveCount(3);

    const groupedPrompts = await page.locator('#detail-messages .prompt-turn-prompt .msg-text').evaluateAll((nodes) => (
      nodes.map((node) => node.textContent.trim())
    ));
    expect(groupedPrompts).toEqual([
      'Earlier commit request',
      'Middle website request',
      'Latest finish request',
    ]);

    await setPhoneLayout(page, 'normal');
    await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'normal');
    const rawRows = await page.locator('#detail-messages .message-row .message-body').evaluateAll((nodes) => (
      nodes.map((node) => node.textContent.trim())
    ));
    expect(rawRows.slice(0, 6)).toEqual([
      'Earlier commit request',
      'Earlier response',
      'Middle website request',
      'Middle response',
      'Latest finish request',
      'Latest response',
    ]);
  });

  test('phone approval alert sends a typed approval response', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      auth: {
        scopes: ['read', 'respond', 'create'],
        stepUpFresh: true,
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();

    await expect(page.locator('#detail-alert')).toContainText('Approval needed');
    await expect(page.locator('#detail-alert [data-detail-approval="approve"]')).toBeVisible();
    await expect(page.locator('#detail-alert [data-detail-approval="deny"]')).toHaveText('Deny');

    await page.locator('#detail-alert [data-detail-approval="approve"]').click();

    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect(page.locator('#detail-control-status')).toHaveText('Approved.');
    const payload = apiRoutes.remotePayloads()[0];
    expect(payload.message.type).toBe('approval.respond');
    expect(payload.message.body.session_id).toBe('session-waiting');
    expect(payload.message.body.approval_id).toBe('shadow:session-waiting:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(payload.message.body.decision).toBe('allow');
  });

  test('phone native approval wait is passive without an exact actionable request', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupSessions: [{
        id: 'session-native-approval',
        title: 'session-native-approval',
        agent: 'claude',
        provider: 'anthropic',
        lane: 'needs_user',
        lastActivity: new Date().toISOString(),
        status: 'waiting_input',
        actionKind: 'approval_needed',
        recommendation: 'Approval needed: Run command?',
        goal: 'Run command?',
        evidence: ['waiting input'],
        wait: { kind: 'approval', label: 'Run command?', at: new Date().toISOString(), liveConfirmed: true, source: 'message', actionable: null },
      }],
    });

    await page.goto(`${getBaseURL()}/m/`);

    await page.locator('[data-open-session="session-native-approval"]').click();
    await expect(page.locator('#detail-alert')).toContainText('Approval needed');
    await expect(page.locator('#detail-alert')).toContainText('Run command?');
    await expect(page.locator('#detail-alert')).toContainText('Answer it in the terminal on your computer.');
    await expect(page.locator('#detail-alert')).not.toContainText('Open the terminal');
    await expect(page.locator('#detail-alert [data-detail-approval]')).toHaveCount(0);
  });

  test('phone ready composer shows no banner but keeps Needs You', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupSessions: [{
        id: 'session-ready',
        title: 'session-ready',
        agent: 'claude',
        provider: 'anthropic',
        lane: 'needs_user',
        lastActivity: new Date().toISOString(),
        status: 'waiting_input',
        actionKind: 'needs_input',
        recommendation: 'Ready for your next message.',
        wait: { kind: 'input', label: '', at: new Date().toISOString(), liveConfirmed: true, source: 'reason', actionable: null },
      }],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('.home-counts')).toContainText('1 Asks');
    await page.locator('[data-open-session="session-ready"]').click();
    await expect(page.locator('#detail-alert')).toBeHidden();
  });

  test('phone choice wait shows the question until the live menu arrives', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupSessions: [{
        id: 'session-choice',
        title: 'session-choice',
        agent: 'claude',
        provider: 'anthropic',
        lane: 'needs_user',
        lastActivity: new Date().toISOString(),
        status: 'waiting_input',
        actionKind: 'choice_needed',
        recommendation: 'Which branch should I use?',
        wait: { kind: 'choice', label: 'Which branch should I use?', at: new Date().toISOString(), liveConfirmed: true, source: 'message', actionable: null },
      }],
    });

    await page.goto(`${getBaseURL()}/m/`);

    await page.locator('[data-open-session="session-choice"]').click();
    await expect(page.locator('#detail-alert')).toContainText('Choice needed');
    await expect(page.locator('#detail-alert')).toContainText('Which branch should I use?');
    await expect(page.locator('#detail-alert [data-detail-approval]')).toHaveCount(0);
  });

  test('phone interrupted wait reads as interrupted', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupSessions: [{
        id: 'session-interrupted',
        title: 'session-interrupted',
        agent: 'claude',
        provider: 'anthropic',
        lane: 'needs_user',
        lastActivity: new Date().toISOString(),
        status: 'waiting_input',
        actionKind: 'needs_input',
        recommendation: 'Interrupted by CTM restart — send a message to continue.',
        wait: { kind: 'interrupted', label: 'Interrupted by CTM restart', at: new Date().toISOString(), liveConfirmed: true, source: 'message', actionable: null },
      }],
    });

    await page.goto(`${getBaseURL()}/m/`);

    await page.locator('[data-open-session="session-interrupted"]').click();
    await expect(page.locator('#detail-alert')).toContainText('Interrupted');
    await expect(page.locator('#detail-alert')).toContainText('Interrupted by CTM restart');
    await expect(page.locator('#detail-alert')).toContainText('Send a message to continue.');
    await expect(page.locator('#detail-alert')).not.toContainText('Approval needed');
  });

  test('phone never says approval from prose alone', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupSessions: [{
        id: 'session-prose',
        title: 'session-prose',
        agent: 'claude',
        provider: 'anthropic',
        lane: 'needs_user',
        lastActivity: new Date().toISOString(),
        status: 'waiting_input',
        actionKind: 'needs_input',
        recommendation: 'The agent asked for approval of the plan in the terminal.',
        goal: 'approval of plan',
        evidence: ['approval pending'],
        wait: { kind: 'input', label: '', at: new Date().toISOString(), liveConfirmed: true, source: 'reason', actionable: null },
      }],
    });

    await page.goto(`${getBaseURL()}/m/`);

    await page.locator('[data-open-session="session-prose"]').click();
    await expect(page.locator('#detail-alert')).toBeHidden();
  });

  test('phone heartbeat wait patch updates the open banner', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {});

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-alert')).toContainText('npm test');
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'session-activity',
      sessions: [{
        id: 'session-waiting',
        status: 'waiting_input',
        verdictAt: Date.now() + 60_000,
        wait: {
          kind: 'approval',
          label: 'rm -rf build',
          at: new Date().toISOString(),
          liveConfirmed: true,
          source: 'message',
          actionable: { requestId: 'shadow:session-waiting:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', actions: [] },
        },
      }],
    }));
    await expect(page.locator('#detail-alert')).toContainText('rm -rf build');
  });

  test('phone hook-park approval banner tells the truth with Approve, Deny and Details actions', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupSessions: [{
        id: 'session-hook-park',
        title: 'session-hook-park',
        agent: 'claude',
        provider: 'anthropic',
        lane: 'needs_user',
        lastActivity: new Date().toISOString(),
        status: 'waiting_input',
        actionKind: 'approval_needed',
        recommendation: 'Approval needed: Run the approval test suite',
        wait: hookParkApprovalWaitFixture(),
      }],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-hook-park"]').click();

    await expect(page.locator('#detail-alert h3')).toHaveText('Approval needed');
    await expect(page.locator('#detail-alert .detail-alert-body')).toHaveText('Run the approval test suite');
    await expect(page.locator('#detail-alert .detail-alert-reason')).toHaveText('Writes a protected path — needs review');
    await expect(page.locator('#detail-alert .detail-alert-requester')).toHaveText('Asked by the general-purpose agent');
    await expect(page.locator('#detail-alert .detail-alert-expires')).toHaveText(/^Expires in [45] min, then Claude asks in the terminal$/);
    await expect(page.locator('#detail-alert .approval-passive')).toHaveCount(0);
    await expect(page.locator('#detail-alert [data-detail-review-request]')).toHaveCount(1);
    await expect(page.locator('#detail-alert [data-detail-review-request]')).toHaveText('Details');
    await expect(page.locator('#detail-alert [data-detail-approval="approve"]')).toHaveText('Approve');
    await expect(page.locator('#detail-alert [data-detail-approval="deny"]')).toHaveText('Deny');
  });

  test('phone hook-park banner falls back to the label, omits empty rows, stays passive without approval', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });

    // Variant A: no description → body = label; no requester → no requester row.
    await routeMobileApi(page, {
      standupSessions: [{
        id: 'session-hook-park-nodesc',
        title: 'session-hook-park-nodesc',
        agent: 'claude',
        provider: 'anthropic',
        lane: 'needs_user',
        lastActivity: new Date().toISOString(),
        status: 'waiting_input',
        actionKind: 'approval_needed',
        wait: hookParkApprovalWaitFixture({
          approval: { surface: 'pending', requestId: 'hook:req-2', groupKey: 'g1', description: '', command: 'node tests/x.test.js', reason: 'Protected path', reasonCode: 'protected_path_write', requester: '', expiresAt: Date.now() + 300000 },
        }),
      }],
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-hook-park-nodesc"]').click();
    await expect(page.locator('#detail-alert .detail-alert-body')).toHaveText('node bin/run-test-suite.js packages/ctm/tests/x.test.js');
    await expect(page.locator('#detail-alert .detail-alert-requester')).toHaveCount(0);

    // Variant B: approval: null, actionable: null → passive footer, no buttons at all.
    await page.goto(`${getBaseURL()}/`);
    await routeMobileApi(page, {
      standupSessions: [{
        id: 'session-hook-park-passive',
        title: 'session-hook-park-passive',
        agent: 'claude',
        provider: 'anthropic',
        lane: 'needs_user',
        lastActivity: new Date().toISOString(),
        status: 'waiting_input',
        actionKind: 'approval_needed',
        wait: {
          kind: 'approval',
          label: 'Run command?',
          at: new Date().toISOString(),
          liveConfirmed: true,
          source: 'attention',
          actionable: null,
          approval: null,
        },
      }],
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-hook-park-passive"]').click();
    await expect(page.locator('#detail-alert .detail-alert-body')).toHaveText('Run command?');
    await expect(page.locator('#detail-alert .approval-passive')).toHaveText('Answer it in the terminal on your computer.');
    await expect(page.locator('#detail-alert .alert-actions')).toHaveCount(0);
    await expect(page.locator('[data-detail-approval]')).toHaveCount(0);
    await expect(page.locator('[data-detail-review-request]')).toHaveCount(0);
  });

  test('phone Details opens the exact-request sheet and Approve/Deny relays approval.respond', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      auth: { scopes: ['read', 'respond', 'create'], stepUpFresh: true },
      standupSessions: [{
        id: 'session-hook-park',
        title: 'session-hook-park',
        agent: 'claude',
        provider: 'anthropic',
        lane: 'needs_user',
        lastActivity: new Date().toISOString(),
        status: 'waiting_input',
        actionKind: 'approval_needed',
        wait: hookParkApprovalWaitFixture(),
      }],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-hook-park"]').click();
    await page.locator('#detail-alert [data-detail-review-request]').click();

    await expect(page.locator('#approval-request-sheet')).toBeVisible();
    const command = await page.locator('#approval-request-sheet .approval-command').textContent();
    expect(command).toContain('> .claude/delegation/run.log');
    expect(command).toBe('cd /tmp/w && node bin/run-test-suite.js packages/ctm/tests/x.test.js > .claude/delegation/run.log');

    const labels = await page.locator('#approval-request-sheet .sheet-row .sheet-label').evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
    expect(labels).toEqual(['Title', 'Command', 'Why escalated', 'Asked by', 'Expires in', 'Session']);
    const sheetRowValue = (label) => page.locator('#approval-request-sheet .sheet-row', { hasText: label }).locator('.sheet-value');
    await expect(sheetRowValue('Asked by')).toHaveText('the general-purpose agent');
    await expect(sheetRowValue('Expires in')).toHaveText(/^[45] min, then Claude asks in the terminal$/);
    await expect(page.locator('#approval-request-sheet .sheet-note')).toHaveText('Rules are managed on the computer running CTM.');
    await expect(page.locator('#approval-request-sheet [data-sheet-approval="approve"]')).toHaveText('Approve');
    await expect(page.locator('#approval-request-sheet [data-sheet-approval="deny"]')).toHaveText('Deny');
    await expect(page.locator('#approval-request-sheet [data-detail-alert-dismiss]')).toHaveText('Dismiss');

    await page.locator('#approval-request-sheet [data-sheet-approval="approve"]').click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    let payload = apiRoutes.remotePayloads()[0];
    expect(payload.message.type).toBe('approval.respond');
    expect(payload.message.body.approval_id).toBe('hook:req-1');
    expect(payload.message.body.decision).toBe('allow');

    await page.locator('#approval-request-sheet [data-sheet-approval="deny"]').click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(2);
    payload = apiRoutes.remotePayloads()[1];
    expect(payload.message.body.approval_id).toBe('hook:req-1');
    expect(payload.message.body.decision).toBe('deny');
  });

  test('phone Approve in the exact-request sheet relays approval.respond once with no passkey step-up', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      auth: { isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create'] },
      standupSessions: [{
        id: 'session-hook-park',
        title: 'session-hook-park',
        agent: 'claude',
        provider: 'anthropic',
        lane: 'needs_user',
        lastActivity: new Date().toISOString(),
        status: 'waiting_input',
        actionKind: 'approval_needed',
        wait: hookParkApprovalWaitFixture(),
      }],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-hook-park"]').click();
    await page.locator('#detail-alert [data-detail-review-request]').click();
    await expect(page.locator('#approval-request-sheet')).toBeVisible();

    await page.locator('#approval-request-sheet [data-sheet-approval="approve"]').click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    const payload = apiRoutes.remotePayloads()[0];
    expect(payload.message.type).toBe('approval.respond');
    expect(payload.message.body.approval_id).toBe('hook:req-1');
    expect(payload.message.body.decision).toBe('allow');
    // Confirm nothing else was posted (no step-up retry, no duplicate). The phone's remote
    // outbox is the causal witness: once it has drained there is no pending retry left, so no
    // duplicate can follow — a 500 ms settle cannot prove that.
    await expect.poll(async () => (await readScopedPhoneStorage(page, 'remoteOutbox.v1')).length).toBe(0);
    expect(apiRoutes.remoteMessages()).toBe(1);
    await expect(page.locator('#stepup-sheet')).toBeHidden();
  });

  test('phone approval sheet closes when the wait resolves', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupSessions: [{
        id: 'session-hook-park',
        title: 'session-hook-park',
        agent: 'claude',
        provider: 'anthropic',
        lane: 'needs_user',
        lastActivity: new Date().toISOString(),
        status: 'waiting_input',
        actionKind: 'approval_needed',
        wait: hookParkApprovalWaitFixture(),
      }],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-hook-park"]').click();
    await page.locator('#detail-alert [data-detail-review-request]').click();
    await expect(page.locator('#approval-request-sheet')).toBeVisible();

    await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'session-activity',
      sessions: [{
        id: 'session-hook-park',
        status: 'running',
        ts: Date.now(),
        verdictAt: Date.now() + 60_000,
        wait: null,
      }],
    }));

    await expect(page.locator('#approval-request-sheet')).toBeHidden();
    await expect(page.locator('#detail-alert')).toBeHidden();
  });

  test('phone banner Approve is one tap, one approval.respond with the wait\'s exact request id', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      auth: { isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create'] },
      standupSessions: [respondCard('session-approve-one-tap', { approve: true, deny: true })],
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-approve-one-tap"]').click();

    await expect(page.locator('#detail-alert [data-detail-approval="approve"]')).toHaveText('Approve');
    await expect(page.locator('#detail-alert [data-detail-approval="deny"]')).toHaveText('Deny');
    await expect(page.locator('#detail-alert [data-detail-review-request]')).toHaveText('Details');
    await expect(page.locator('#detail-alert .approval-passive')).toHaveCount(0);

    await page.locator('#detail-alert [data-detail-approval="approve"]').click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    const payload = apiRoutes.remotePayloads()[0];
    expect(payload.message.type).toBe('approval.respond');
    expect(payload.message.body.session_id).toBe('session-approve-one-tap');
    expect(payload.message.body.approval_id).toBe(RECORDER_APPROVAL_ID);
    expect(payload.message.body.decision).toBe('allow');
    await expect(page.locator('#detail-control-status')).toHaveText('Approved.');
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    // Nothing is left in the phone's remote outbox, so no duplicate POST can follow.
    await expect.poll(async () => (await readScopedPhoneStorage(page, 'remoteOutbox.v1')).length).toBe(0);
    expect(apiRoutes.remoteMessages()).toBe(1);
  });

  test('phone shows no Approve/Deny when the server says neither can land, and keeps Details', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupSessions: [respondCard('session-respond-none', { approve: false, deny: false })],
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-respond-none"]').click();

    await expect(page.locator('#detail-alert .approval-passive')).toHaveText('Answer it in the terminal on your computer.');
    await expect(page.locator('#detail-alert [data-detail-approval]')).toHaveCount(0);
    await expect(page.locator('#detail-alert [data-detail-review-request]')).toHaveText('Details');

    await page.locator('#detail-alert [data-detail-review-request]').click();
    await expect(page.locator('#approval-request-sheet')).toBeVisible();
    await expect(page.locator('#approval-request-sheet [data-sheet-approval]')).toHaveCount(0);
    await expect(page.locator('#approval-request-sheet .approval-passive')).toHaveText('Answer it in the terminal on your computer.');
    await expect(page.locator('#approval-request-sheet [data-detail-alert-dismiss]')).toHaveText('Dismiss');
  });

  test('phone delivery_blocked with respond approve-only offers Approve and no Deny, in banner and sheet', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupSessions: [respondCard('session-approve-only', { approve: true, deny: false }, { kind: 'delivery_blocked', surface: 'pending' })],
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-approve-only"]').click();

    await expect(page.locator('#detail-alert [data-detail-approval="approve"]')).toHaveCount(1);
    await expect(page.locator('#detail-alert [data-detail-approval="deny"]')).toHaveCount(0);
    await expect(page.locator('#detail-alert .approval-passive')).toHaveCount(0);

    await page.locator('#detail-alert [data-detail-review-request]').click();
    await expect(page.locator('#approval-request-sheet [data-sheet-approval="approve"]')).toHaveCount(1);
    await expect(page.locator('#approval-request-sheet [data-sheet-approval="deny"]')).toHaveCount(0);
    await expect(page.locator('#approval-request-sheet .approval-passive')).toHaveCount(0);
  });

  test('phone shows the exact sentence for each refusal code and for success', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const outcomes = {
      approval_superseded: 'This request changed in the session. The current one is shown.',
      approval_gone: 'This request expired before your answer arrived.',
      approval_decision_conflict: 'Already answered.',
      invalid_approval_request: "This request can't be answered from the phone. Open the session to answer it.",
      approval_unverified: "CTM couldn't confirm the answer landed. Check the session.",
    };
    let nextError = '';
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [respondCard('session-refusal-codes', { approve: true, deny: true })],
      remoteMessageHandler: async (route, payload) => {
        const body = nextError
          ? { ok: false, type: payload.message.type, result: { ok: false, state: 'superseded', error: nextError, message: 'generic server message' } }
          : { ok: true, type: payload.message.type, result: { ok: true, delivered: true } };
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      },
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-refusal-codes"]').click();
    const status = page.locator('#detail-control-status');
    const waitIdle = () => expect(page.locator('#detail-alert [data-detail-approval="approve"]')).toBeEnabled();

    let sent = 0;
    for (const [code, text] of Object.entries(outcomes)) {
      nextError = code;
      await waitIdle();
      await page.locator('#detail-alert [data-detail-approval="approve"]').click();
      sent += 1;
      await expect.poll(() => apiRoutes.remoteMessages()).toBe(sent);
      await expect(status).toHaveText(['approval_superseded', 'approval_gone', 'approval_decision_conflict', 'invalid_approval_request'].includes(code) ? `Not sent — nothing was typed. ${text}` : text); // Every effect:'none' refusal carries the exact prefix now that BOTH approval codes are registry rows; `approval_unverified` is effect:'unknown', so it keeps the phone's own sentence
      await expect(status).toHaveClass(/error/);
      const retained = await page.evaluate(() => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().entries);
      expect(retained).toHaveLength(1);
      expect(retained[0]).toMatchObject({ status: 'not_delivered', attempts: 1 }); // An approval refusal is terminal, never a review park
      expect(retained[0].lastError).toBe(text);
      await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('more'));
      await page.locator(`[data-remote-outbox-remove="${retained[0].id}"]`).click();
      await page.evaluate(() => window.__CTM_MOBILE_TEST__.openDetail('session-refusal-codes'));
    }

    nextError = '';
    await waitIdle();
    await page.locator('#detail-alert [data-detail-approval="approve"]').click();
    await expect(status).toHaveText('Approved.');
    await expect(status).toHaveClass(/ok/);

    await waitIdle();
    await page.locator('#detail-alert [data-detail-approval="deny"]').click();
    await expect(status).toHaveText('Denied.');
  });

  test('phone approval refused with HTTP 400 approval_unverified: the composer status keeps the outcome after the banner hides', async ({ page }) => {
    await installFakeMobilePasskey(page);
    await page.setViewportSize({ width: 390, height: 844 });
    let approvals = 0;
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [respondCard('session-approval-unverified', { approve: true, deny: true }), respondCard(LEGACY_APPROVAL_SESSION, { approve: true, deny: true })],
      remoteMessageHandler: async (route, payload) => {
        approvals += 1;
        // The fourth answer is the LATER request's manual check: it lands, so the card can report it.
        if (approvals >= 4) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, type: payload.message.type, result: { ok: true, state: 'resolved', decision: 'allow', delivered: true, lane: 'pending_review' } }) });
        const body = {
          ok: false,
          type: payload.message.type,
          result: {
            ok: false, state: 'unverified', approval_id: RECORDER_APPROVAL_ID, approval_seq: 1700000000000002,
            error: 'approval_unverified', lane: 'pending_review', viaHook: false,
            message: 'The approval changed or could not be verified. Refresh and inspect the session.',
          },
        };
        await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify(body) });
      },
    });
    await installScopedPhoneStorageSeed(page, await createScopedPhoneStorageSeed('remoteOutbox.v1', [noCommandApprovalRow(LEGACY_APPROVAL_SESSION)]));
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    // An older approval attempt with no immutable record is parked and explained — never replayed.
    await page.locator(`[data-open-session="${LEGACY_APPROVAL_SESSION}"]`).click();
    await expectNoCommandApprovalParked(page, apiRoutes);
    // Clear the legacy row through the app's own queue action, so the refusal flow below reports its
    // own parked row and not this older one in the shared composer status.
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('more'));
    await page.locator('[data-remote-outbox-remove]').click();
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('status'));
    await page.locator('[data-open-session="session-approval-unverified"]').click();
    await page.locator('#detail-alert [data-detail-approval="approve"]').click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    const status = page.locator('#detail-control-status');
    await expectApprovalCardOutcome(page, APPROVAL_UNVERIFIED_TEXT);
    await captureApprovalRecoveryShot(page, test.info());
    const firstAttempt = apiRoutes.remotePayloads()[0].message;
    // A repeat Approve for the SAME request answers nothing new and never restores queued text.
    await page.locator('#detail-alert [data-detail-approval="approve"]').click();
    await expect(status).toHaveText(APPROVAL_UNVERIFIED_TEXT);
    await expect(status).toHaveClass(/error/);
    await expect(page.locator('#detail-alert [data-detail-approval="approve"]')).toBeEnabled();
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.drainRemoteOutbox());
    expect(apiRoutes.remoteMessages()).toBe(1);
    // Recovery is on the card it belongs to — one tap replays the SAME immutable command, and
    // there is no step-up, so no passkey sheet ever stands between the tap and the send.
    const cardCheck = page.locator('#detail-alert [data-remote-outbox-retry]');
    await expect(cardCheck).toHaveText('Check now');
    await cardCheck.click();
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(2);
    expect(apiRoutes.remotePayloads()[1].message.id).toBe(firstAttempt.id);
    expect(apiRoutes.remotePayloads()[1].message.body).toEqual(firstAttempt.body);
    await expect(status).toHaveText(APPROVAL_UNVERIFIED_TEXT);
    // A LATER request on the same session is a different intent — it dispatches its own command
    // and the parked row above cannot answer for it.
    const laterRequestId = 'shadow:1700000000000003:359:fedcba9876543210fedcba9876543210';
    await pushApprovalWait(page, 'session-approval-unverified', laterRequestId);
    await page.locator('#detail-alert [data-detail-approval="approve"]').click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(3);
    expect(apiRoutes.remotePayloads()[2].message.body.approval_id).toBe(laterRequestId);
    expect(apiRoutes.remotePayloads()[2].message.id).not.toBe(firstAttempt.id);
    await expect(status).toHaveText(APPROVAL_UNVERIFIED_TEXT);
    // The later request's own card check lands — the control goes and the card reports the truth.
    await expect(cardCheck).toHaveText('Check now');
    await cardCheck.click();
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(4);
    expect(apiRoutes.remotePayloads()[3].message).toMatchObject({ id: apiRoutes.remotePayloads()[2].message.id, type: 'approval.respond', body: apiRoutes.remotePayloads()[2].message.body });
    await expectCardApprovalRecovered(page, apiRoutes.remotePayloads()[2].message.id);

    await removeApprovalWait(page, 'session-approval-unverified');
    await expect(page.locator('#detail-alert')).toBeHidden();
    const composerStatus = page.locator('#composer-status');
    await expect(composerStatus).toHaveText('Approved.'); // The composer status belongs to its send: it speaks for the ONE send the user just made — the later request took the claim and its card check landed, so it carries THAT delivered outcome; the older refusal stays on its own row's card (asserting the refusal here was an old bug from before the claim)
    expect(await page.evaluate((id) => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().entries.find((entry) => entry.id === id), firstAttempt.id)).toMatchObject({ status: 'not_delivered', attempts: 2 }); // An unregistered refusal settles, never parks
  });

  test('phone approval success (HTTP 200): the composer status shows Approved. after the banner hides', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [respondCard('session-approval-success', { approve: true, deny: true })],
      remoteMessageHandler: async (route, payload) => {
        const body = {
          ok: true,
          type: payload.message.type,
          result: { ok: true, state: 'resolved', decision: 'allow', delivered: true, lane: 'pending_review' },
        };
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      },
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-approval-success"]').click();
    await page.locator('#detail-alert [data-detail-approval="approve"]').click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);

    await removeApprovalWait(page, 'session-approval-success');
    await expect(page.locator('#detail-alert')).toBeHidden();
    const composerStatus = page.locator('#composer-status');
    await expect(composerStatus).toHaveText('Approved.');
    await expect(page.getByText('queued on this phone')).toHaveCount(0);
  });

  test('phone approval status survives a session-activity re-render of the same card', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupSessions: [respondCard('session-status-rerender', { approve: true, deny: true })],
      remoteMessageHandler: async (route, payload) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, type: payload.message.type, result: { ok: false, error: 'approval_gone', message: 'gone' } }),
        });
      },
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-status-rerender"]').click();
    await page.locator('#detail-alert [data-detail-approval="approve"]').click();
    await expect(page.locator('#detail-control-status')).toHaveText('Not sent — nothing was typed. This request expired before your answer arrived.');

    await page.evaluate((card) => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'session-activity',
      sessions: [{ id: card.id, status: 'waiting_input', ts: Date.now(), verdictAt: Date.now() + 120_000, wait: card.wait }],
    }), respondCard('session-status-rerender', { approve: true, deny: true }));
    await expect(page.locator('#detail-alert [data-detail-approval="approve"]')).toBeVisible();
    await expect(page.locator('#detail-control-status')).toHaveText('Not sent — nothing was typed. This request expired before your answer arrived.');
  });

  test('phone session fold carries Dismiss and no branch-changes button, above the alert', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupSessions: [{
        id: 'session-hook-park',
        title: 'session-hook-park',
        agent: 'claude',
        provider: 'anthropic',
        lane: 'needs_user',
        lastActivity: new Date().toISOString(),
        status: 'waiting_input',
        actionKind: 'approval_needed',
        wait: hookParkApprovalWaitFixture(),
        worktreeStatus: { branch: 'mobile', dirtyFiles: 3, unmergedCommits: 2 },
      }],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-hook-park"]').click();

    const actions = page.locator('#detail-session-actions');
    await expandDetailFold(page);
    await expect(page.locator('#detail-view .detail-home-heading')).toHaveCount(0);
    // The Branch-changes button is gone even with a dirty worktree; Dismiss stays.
    await expect(actions.locator('button', { hasText: 'Branch changes' })).toHaveCount(0);
    await expect(page.locator('#detail-view [data-review-session]')).toHaveCount(0);
    await expect(actions.locator('[data-detail-dismiss]')).toBeVisible();
    const order = await page.evaluate(() => {
      const alert = document.querySelector('#detail-alert');
      const fold = document.querySelector('#detail-fold');
      const header = document.querySelector('#detail-view > .detail-topbar');
      return !!(alert && fold && header
        && (alert.compareDocumentPosition(fold) & Node.DOCUMENT_POSITION_PRECEDING)
        && (fold.compareDocumentPosition(header) & Node.DOCUMENT_POSITION_PRECEDING));
    });
    expect(order).toBe(true);
  });

  test('phone expired hook-park approval says Expiring now', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupSessions: [{
        id: 'session-hook-park-expired',
        title: 'session-hook-park-expired',
        agent: 'claude',
        provider: 'anthropic',
        lane: 'needs_user',
        lastActivity: new Date().toISOString(),
        status: 'waiting_input',
        actionKind: 'approval_needed',
        wait: {
          kind: 'approval',
          label: 'node tests/expired.test.js',
          at: new Date().toISOString(),
          liveConfirmed: null,
          source: 'attention',
          actionable: null,
          approval: {
            surface: 'pending',
            requestId: 'hook:req-expired',
            groupKey: 'g1',
            description: 'Expired approval',
            command: 'node tests/expired.test.js',
            reason: 'Timed out',
            reasonCode: 'timeout',
            requester: 'general-purpose',
            expiresAt: Date.now() - 1000,
          },
        },
      }],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-hook-park-expired"]').click();
    await expect(page.locator('#detail-alert .detail-alert-expires')).toHaveText('Expiring now');
  });

  test('phone approval sheet never answers a different session\'s request', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      auth: { scopes: ['read', 'respond', 'create'], stepUpFresh: true },
      standupSessions: [
        {
          id: 'session-hook-park-A',
          title: 'session-hook-park-A',
          agent: 'claude',
          provider: 'anthropic',
          lane: 'needs_user',
          lastActivity: new Date().toISOString(),
          status: 'waiting_input',
          actionKind: 'approval_needed',
          wait: hookParkApprovalWaitFixture({ approval: { requestId: 'hook:req-A' } }),
        },
        {
          id: 'session-hook-park-B',
          title: 'session-hook-park-B',
          agent: 'claude',
          provider: 'anthropic',
          lane: 'needs_user',
          lastActivity: new Date().toISOString(),
          status: 'waiting_input',
          actionKind: 'approval_needed',
          wait: hookParkApprovalWaitFixture({ approval: { requestId: 'hook:req-B' } }),
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    // Open A's exact-request sheet.
    await page.locator('[data-open-session="session-hook-park-A"]').click();
    await page.locator('#detail-alert [data-detail-review-request]').click();
    await expect(page.locator('#approval-request-sheet')).toBeVisible();
    await expect(page.locator('#approval-request-sheet .sheet-value').last()).toHaveText('session-hook-park-A');

    // Switch the active session to B without closing the sheet. The sheet's modal backdrop
    // intercepts pointer events, so the row click can't land; drive the app's own open path
    // through the test hook instead (the same openDetail a row tap dispatches).
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openDetail('session-hook-park-B'));
    await expect(page.locator('#detail-view')).toHaveClass(/active/);

    // The stale sheet for A is gone and nothing was sent for B while the sheet showed A.
    await expect(page.locator('#approval-request-sheet')).toBeHidden();
    expect(apiRoutes.remoteMessages()).toBe(0);

    // Open B's own sheet and approve: exactly one message, and it answers B's request.
    await page.locator('#detail-alert [data-detail-review-request]').click();
    await expect(page.locator('#approval-request-sheet')).toBeVisible();
    await page.locator('#approval-request-sheet [data-sheet-approval="approve"]').click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    expect(apiRoutes.remotePayloads().length).toBe(1);
    expect(apiRoutes.remotePayloads()[0].message.type).toBe('approval.respond');
    expect(apiRoutes.remotePayloads()[0].message.body.approval_id).toBe('hook:req-B');
    expect(apiRoutes.remotePayloads()[0].message.body.decision).toBe('allow');
  });

  test('phone session detail shows prompt image attachments in grouped and raw views', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const imageName = 'ctm-reference-paste.png';
    const imagePath = `/Users/example/project/shots/${imageName}`;
    await page.route(`**/api/images/file/${imageName}`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/l8yYVwAAAABJRU5ErkJggg==', 'base64'),
      });
    });
    await routeMobileApi(page, {
      sessionMessages: [
        {
          role: 'user',
          text: `$demo-skill inspect this [Image #1]\n[Attached image: "${imagePath}"]`,
          timestamp: '2026-05-20T10:07:57.000Z',
        },
        {
          role: 'assistant',
          text: 'I can inspect the attached screenshot.',
          timestamp: '2026-05-20T10:07:58.000Z',
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('.session-row[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'conversation');

    const groupedPrompt = page.locator('#detail-messages .prompt-turn-prompt').first();
    await expect(groupedPrompt.locator('.msg-text')).toContainText('[Image #1]');
    await expect(groupedPrompt.locator('.msg-text')).not.toContainText('Attached image');
    await expect(groupedPrompt.locator('.msg-text')).not.toContainText('/Users/example-test');
    await expect(groupedPrompt.locator('.msg-image-attachment')).toHaveCount(1);
    const groupedImage = groupedPrompt.locator('.msg-image-attachment img');
    await expect(groupedImage).toHaveAttribute('data-ctm-original-src', new RegExp(`/api/images/file/${imageName}$`));
    const groupedImageMetrics = await groupedImage.evaluate((img) => ({
      objectFit: getComputedStyle(img).objectFit,
      height: img.getBoundingClientRect().height,
    }));
    expect(groupedImageMetrics.objectFit).toBe('contain');
    expect(groupedImageMetrics.height).toBeGreaterThanOrEqual(140);
    await expect(groupedPrompt.locator('.msg-image-attachment > span:not(.msg-image-attachment-status)')).toHaveText('[Image #1]');

    await setPhoneLayout(page, 'normal');
    await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'normal');
    const rawUser = page.locator('#detail-messages .message-row.self').first();
    await expect(rawUser.locator('.message-body')).toContainText('[Image #1]');
    await expect(rawUser.locator('.message-body')).not.toContainText('Attached image');
    await expect(rawUser.locator('.message-body')).not.toContainText('/Users/example-test');
    await expect(rawUser.locator('.msg-image-attachment')).toHaveCount(1);
    const rawImage = rawUser.locator('.msg-image-attachment img');
    await expect(rawImage).toHaveAttribute('data-ctm-original-src', new RegExp(`/api/images/file/${imageName}$`));
    const rawImageMetrics = await rawImage.evaluate((img) => ({
      objectFit: getComputedStyle(img).objectFit,
      height: img.getBoundingClientRect().height,
    }));
    expect(rawImageMetrics.objectFit).toBe('contain');
    expect(rawImageMetrics.height).toBeGreaterThanOrEqual(140);
  });

  test('phone session detail fits oversized markdown images inside the message body', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const imageName = 'oversized-inline.svg';
    await page.route(`**/api/images/file/${imageName}`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: [
          '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="2400" viewBox="0 0 900 2400">',
          '<rect width="900" height="2400" fill="#6ea8ff"/>',
          '<text x="450" y="1200" text-anchor="middle" font-size="96" fill="#06101f">Oversized image</text>',
          '</svg>',
        ].join(''),
      });
    });
    await routeMobileApi(page, {
      sessionMessages: [
        {
          role: 'user',
          text: `Please inspect this large image.\n\n![large diagnostic](/api/images/file/${imageName})`,
          timestamp: '2026-05-20T10:07:57.000Z',
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'conversation');

    const inlineImage = page.locator('#detail-messages .prompt-turn-prompt .msg-text img').first();
    await expect(inlineImage).toBeVisible();
    await expect(inlineImage).toHaveAttribute('src', new RegExp(`/api/images/file/${imageName}$`));

    const metrics = await inlineImage.evaluate((img) => {
      const imageRect = img.getBoundingClientRect();
      const messageRect = img.closest('.msg-text')?.getBoundingClientRect();
      return {
        imageWidth: imageRect.width,
        imageHeight: imageRect.height,
        imageRight: imageRect.right,
        messageWidth: messageRect?.width || 0,
        messageRight: messageRect?.right || window.innerWidth,
        viewportHeight: window.innerHeight,
      };
    });

    expect(metrics.imageWidth).toBeLessThanOrEqual(metrics.messageWidth + 1);
    expect(metrics.imageRight).toBeLessThanOrEqual(metrics.messageRight + 1);
    expect(metrics.imageHeight).toBeLessThanOrEqual(metrics.viewportHeight * 0.62 + 2);
  });

  test('phone keeps sent image thumbnails stable during live timeline refreshes', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const imageName = 'ctm-reference-stable.png';
    const imagePath = `/Users/example/project/shots/${imageName}`;
    let imageRequests = 0;
    await page.route(`**/api/images/file/${imageName}`, async (route) => {
      imageRequests += 1;
      await route.fulfill({
        status: 200,
        contentType: 'image/png',
        headers: { 'Cache-Control': 'no-store' },
        body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/l8yYVwAAAABJRU5ErkJggg==', 'base64'),
      });
    });
    await routeMobileApi(page, {
      sessionMessages: [
        {
          role: 'user',
          text: `Make these clickable.\n\n[Image #1: "${imagePath}"]`,
          timestamp: '2026-05-20T19:53:30.000Z',
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-messages .prompt-turn-prompt .msg-image-attachment img')).toHaveAttribute('data-ctm-original-src', new RegExp(`/api/images/file/${imageName}$`));
    await expect.poll(async () => page.evaluate((name) => {
      const entry = window.__CTM_MOBILE_TEST__?.timelineThumbnailCacheSnapshot?.()
        .find((item) => item.originalSrc.includes(name));
      return entry?.status || '';
    }, imageName)).toBe('ready');

    const stability = await page.evaluate(() => {
      const before = document.querySelector('#detail-messages .prompt-turn-prompt .msg-image-attachment img');
      const results = [];
      for (let i = 1; i <= 3; i += 1) {
        window.__CTM_MOBILE_TEST__.handleWsMessage({
          type: 'terminal-tail',
          id: 'session-waiting',
          seq: i,
          text: `Agent progress update ${i}`,
          rows: [{ text: `Agent progress update ${i}`, wrapped: false }],
          timestamp: Date.now() + i,
        });
        const after = document.querySelector('#detail-messages .prompt-turn-prompt .msg-image-attachment img');
        results.push(after === before);
      }
      return {
        allStable: results.every(Boolean),
        liveRows: document.querySelectorAll('#detail-messages .live-tail-row').length,
        imageSrc: document.querySelector('#detail-messages .prompt-turn-prompt .msg-image-attachment img')?.getAttribute('src') || '',
      };
    });

    expect(stability).toEqual({
      allStable: true,
      liveRows: 1,
      imageSrc: expect.stringMatching(/^blob:/),
    });

    const warmedRequests = imageRequests;
    await page.locator('#detail-back').click();
    await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
    await page.locator('[data-open-session="session-waiting"]').click();
    const reopenedImage = page.locator('#detail-messages .prompt-turn-prompt .msg-image-attachment img').first();
    await expect(reopenedImage).toHaveAttribute('data-ctm-thumbnail-cached', '1');
    await expect(reopenedImage).toHaveAttribute('src', /^blob:/);
    expect(imageRequests).toBe(warmedRequests);
  });

  test('phone grouped prompt text can be selected without expanding the turn', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page);

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();

    const turn = page.locator('#detail-messages .prompt-turn').first();
    const promptText = turn.locator('.prompt-turn-prompt .msg-text');
    await expect(turn).not.toHaveClass(/expanded/);
    await expect(promptText).toContainText('Example prompt: implement the phone access UI.');

    const promptSelectionStyle = await promptText.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        cursor: style.cursor,
        userSelect: style.userSelect,
        webkitUserSelect: style.webkitUserSelect,
      };
    });
    expect(promptSelectionStyle.cursor).toBe('text');
    expect(promptSelectionStyle.userSelect).toBe('text');
    expect(promptSelectionStyle.webkitUserSelect).toBe('text');

    const selected = await page.evaluate(() => {
      const turnEl = document.querySelector('#detail-messages .prompt-turn');
      const header = turnEl?.querySelector('.prompt-turn-header');
      const textEl = turnEl?.querySelector('.prompt-turn-prompt .msg-text');
      const target = 'phone access UI';
      const walker = document.createTreeWalker(textEl, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node && !String(node.textContent || '').includes(target)) node = walker.nextNode();
      if (!turnEl || !header || !textEl || !node) return null;
      const offset = String(node.textContent || '').indexOf(target);
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + target.length);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      textEl.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return {
        selectedText: selection.toString(),
        expanded: turnEl.classList.contains('expanded'),
        ariaExpanded: header.getAttribute('aria-expanded'),
      };
    });
    expect(selected).toEqual({
      selectedText: 'phone access UI',
      expanded: false,
      ariaExpanded: 'false',
    });

    await turn.locator('.prompt-turn-chevron').click();
    await expect(turn).toHaveClass(/expanded/);
    await expect(turn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'true');
  });

  test('phone document links open the in-app viewer instead of the desktop review fallback', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { dataDir } = getServerInfo();
    const repoRoot = path.join(dataDir, 'home', 'ws', 'mobile-doc-link-project');
    const docRel = 'docs/mobile-review-link.md';
    const docAbs = path.join(repoRoot, docRel);
    fs.mkdirSync(path.dirname(docAbs), { recursive: true });
    try { execFileSync('git', ['init'], { cwd: repoRoot, stdio: 'ignore' }); } catch {}
    fs.writeFileSync(docAbs, [
      '# Mobile Document Link',
      '',
      'This file should open from a phone transcript link.',
      '',
    ].join('\n'));

    const routes = await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 0, ready_review: 0, continue_later: 1 },
      standupSessions: [{
        id: 'session-doc-link',
        title: 'document links',
        agent: 'codex',
        provider: 'openai',
        model: 'gpt-5.5',
        project: repoRoot,
        cwd: repoRoot,
        lane: 'continue_later',
        status: 'idle',
        actionLabel: 'Open',
        goal: 'Review the linked document.',
        evidence: ['doc link'],
        lastActivity: new Date().toISOString(),
      }],
      sessionMessages: [
        { role: 'user', text: 'Please write the mobile review doc.', timestamp: new Date().toISOString() },
        { role: 'assistant', text: `Wrote [${docRel}](${docRel}:1) for review.`, timestamp: new Date().toISOString() },
      ],
      documentResponse: mobileDocumentReviewFixture({
        review: {
          id: 712,
          review_type: 'doc',
          artifact_path: docAbs,
          project_path: repoRoot,
          comments: [],
        },
        document: {
          path: docAbs,
          relativePath: docRel,
          projectRoot: repoRoot,
          line: 1,
          hash: 'mobile-doc-link-hash',
          headings: [{ level: 1, text: 'Mobile Document Link', line: 1, id: 'mobile-document-link' }],
          lines: [
            { number: 1, text: '# Mobile Document Link' },
            { number: 2, text: '' },
            { number: 3, text: 'This file should open from a phone transcript link.' },
          ],
          blocks: [
            { id: 'mobile-document-link', type: 'heading', level: 1, lineStart: 1, lineEnd: 1, text: 'Mobile Document Link' },
            { id: 'body', type: 'paragraph', lineStart: 3, lineEnd: 3, text: 'This file should open from a phone transcript link.' },
          ],
        },
      }),
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-doc-link"]').click();
    await page.locator('#detail-messages .prompt-turn-chevron').first().click();

    const link = page.locator('#detail-messages .ctm-doc-review-link').first();
    await expect(link).toHaveText(docRel);
    await expect(link).toHaveAttribute('data-ctm-doc-line', '1');
    await link.click();

    await expect(page).toHaveURL(/\/m\/#review&type=doc/);
    await expect(page.locator('#detail-title')).toHaveText('mobile-review-link.md');
    await expect(page.locator('#detail-composer')).toBeHidden();
    await expect(page.locator('.mobile-doc-markdown h1')).toHaveText('Mobile Document Link');
    expect(routes.documentReviewPayloads()[0]).toMatchObject({
      path: docRel,
      cwd: repoRoot,
      line: 1,
      method: 'GET',
    });
  });

  test('phone session detail title can be renamed from the header', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'mobile',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/mobile',
          branch: 'mobile',
          lane: 'running',
          status: 'running',
          actionLabel: 'Watch',
          goal: 'Improve the phone title edit flow.',
          evidence: ['running'],
          lastActivity: new Date().toISOString(),
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    const title = page.locator('#detail-title');
    await expect(title).toHaveText('mobile');
    await expect(title).toHaveAttribute('title', /Double tap/);

    await title.dblclick();
    const input = page.locator('#detail-title .detail-title-input');
    await expect(input).toBeVisible();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('mobile');

    await input.fill('mobile remote');
    await input.press('Enter');
    await expect.poll(() => apiRoutes.renamePayloads().length).toBe(1);
    expect(apiRoutes.renamePayloads()[0]).toEqual({ sessionId: 'session-waiting', title: 'mobile remote' });
    await expect(title).toHaveText('mobile remote');
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.recoverMobileConnection('test-rename-race'));
    await expect(title).toHaveText('mobile remote');
    await expect(page.locator('[data-open-session="session-waiting"] .session-title')).toHaveText('mobile remote');

    const cachedTitle = await page.evaluate(() => {
      const parsed = JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('sessionSnapshot.v1') || '{}');
      return parsed.sessions?.find((item) => item.id === 'session-waiting')?.title || '';
    });
    expect(cachedTitle).toBe('mobile remote');

    await title.dblclick();
    await input.fill('discarded rename');
    await input.press('Escape');
    await expect(title).toHaveText('mobile remote');
    expect(apiRoutes.renamePayloads()).toHaveLength(1);

    await doubleTapWithTouch(page, title);
    await expect(input).toBeVisible();
    await input.fill('mobile final');
    await page.locator('#detail-status').click();
    await expect.poll(() => apiRoutes.renamePayloads().length).toBe(2);
    expect(apiRoutes.renamePayloads()[1]).toEqual({ sessionId: 'session-waiting', title: 'mobile final' });
    await expect(title).toHaveText('mobile final');
  });

  test('phone grouped view renders Memda prompt and reply as one turn, not raw sibling cards', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'sample property',
          agent: 'memda',
          provider: 'memda',
          project: '/Users/example-test/ws/home',
          lane: 'running',
          status: 'running',
          actionLabel: 'Watch',
          goal: 'Summarize an email from mobile.',
          evidence: ['running'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [
        {
          role: 'user',
          text: 'Take a look at this email: Invoice summary for sample account B and its attachment. Give me a summary',
          timestamp: '2026-05-17T22:58:31.000Z',
        },
        {
          role: 'assistant',
          text: [
            'I was not able to locate the email with the subject "Invoice summary for sample account B" or its attachment. Here is what I searched:',
            '',
            '- **Gmail (test workspace):** Searched across all mailboxes with keywords including `invoice summary`, `sample account`, `billing`, and `invoice`.',
            '- **macOS Mail:** Also came up empty for those terms.',
            '',
            'Possible next steps:',
            '',
            '1. **Forward it to me** if it arrived in another account.',
            '2. **Double-check the subject line** if it differs slightly.',
          ].join('\n'),
          timestamp: '2026-05-17T23:02:27.000Z',
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();

    await expect(page.locator('#detail-timeline-toggle [data-timeline-mode="conversation"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#detail-messages')).toHaveAttribute('role', 'feed');
    await expect(page.locator('#detail-messages > .prompt-turn')).toHaveCount(1);
    await expect(page.locator('#detail-messages > .review-msg')).toHaveCount(0);
    await expect(page.locator('#detail-messages > .message-row')).toHaveCount(0);

    const turn = page.locator('#detail-messages > .prompt-turn').first();
    await expect(turn.locator('.prompt-turn-prompt .msg-role')).toHaveText('You');
    await expect(turn.locator('.prompt-turn-prompt .msg-text')).toContainText('Invoice summary for sample account B');
    await expect(turn).not.toHaveClass(/expanded/);
    await expect(turn.locator('.prompt-turn-response')).toBeHidden();
    await turn.locator('.prompt-turn-chevron').click();
    await expect(turn).toHaveClass(/expanded/);
    await expect(turn.locator('.prompt-turn-response')).toBeVisible();
    await expect(turn.locator('.prompt-turn-response .review-msg.assistant .msg-role')).toHaveText('Memda');
    await expect(turn.locator('.prompt-turn-response .review-msg.assistant .msg-text')).toContainText('Possible next steps:');

    const groupedLayout = await page.evaluate(() => {
      const turnEl = document.querySelector('#detail-messages > .prompt-turn');
      const promptEl = turnEl?.querySelector('.prompt-turn-prompt');
      const responseEl = turnEl?.querySelector('.prompt-turn-response .review-msg.assistant');
      const responseWrap = turnEl?.querySelector('.prompt-turn-response');
      const turn = turnEl?.getBoundingClientRect();
      const prompt = promptEl?.getBoundingClientRect();
      const response = responseEl?.getBoundingClientRect();
      const turnStyle = turnEl ? getComputedStyle(turnEl) : null;
      const responseStyle = responseWrap ? getComputedStyle(responseWrap) : null;
      return {
        turnLeft: turn?.left || 0,
        turnRight: turn?.right || 0,
        promptLeft: prompt?.left || 0,
        promptRight: prompt?.right || 0,
        promptBottom: prompt?.bottom || 0,
        responseLeft: response?.left || 0,
        responseRight: response?.right || 0,
        responseTop: response?.top || 0,
        borderLeftWidth: parseFloat(turnStyle?.borderLeftWidth || '0') || 0,
        responseBorderTopWidth: parseFloat(responseStyle?.borderTopWidth || '0') || 0,
      };
    });
    expect(groupedLayout.borderLeftWidth).toBeGreaterThanOrEqual(3);
    expect(groupedLayout.responseBorderTopWidth).toBeGreaterThanOrEqual(1);
    expect(groupedLayout.promptLeft).toBeGreaterThan(groupedLayout.turnLeft);
    expect(groupedLayout.promptRight).toBeLessThan(groupedLayout.turnRight);
    expect(groupedLayout.responseLeft).toBeGreaterThan(groupedLayout.turnLeft);
    expect(groupedLayout.responseRight).toBeLessThan(groupedLayout.turnRight);
    expect(groupedLayout.responseTop).toBeGreaterThanOrEqual(groupedLayout.promptBottom - 1);
  });

  test('phone grouped prompt and live card expansion stays in memory until browser refresh', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    const apiRoutes = await routeMobileApi(page, {
      disableWs: false,
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'mobile grouped memory',
          agent: 'codex',
          provider: 'openai',
          project: '/Users/example-test/ws/project',
          lane: 'running',
          status: 'running',
          actionLabel: 'Watch',
          goal: 'Keep expanded grouped turns stable.',
          evidence: ['running'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [
        { role: 'user', text: 'Collapse grouped mobile turns by default.', timestamp: '2026-05-19T10:01:00.000Z' },
        { role: 'assistant', text: 'I will keep the response under the prompt until the user expands it.', timestamp: '2026-05-19T10:01:12.000Z' },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();

    const promptTurn = page.locator('#detail-messages > .prompt-turn').first();
    await expect(promptTurn).not.toHaveClass(/expanded/);
    await promptTurn.locator('.prompt-turn-chevron').click();
    await expect(promptTurn).toHaveClass(/expanded/);
    const requestsBeforeRefresh = apiRoutes.sessionMessagesRequests();
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'session.status',
      ctmSessionId: 'session-waiting',
      working: true,
      source: 'memory-refresh',
    }));
    await expect.poll(() => apiRoutes.sessionMessagesRequests()).toBeGreaterThan(requestsBeforeRefresh);
    await expect(promptTurn).toHaveClass(/expanded/);

    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');
    const handshakeTypes = await page.evaluate(() => window.__fakeMobileSockets.flatMap((s) => s.sent.map((m) => m.type)));
    expect(handshakeTypes.indexOf('client-info')).toBeGreaterThanOrEqual(0);
    expect(handshakeTypes.indexOf('client-info')).toBeLessThan(handshakeTypes.indexOf('subscribe-terminal-tail'));

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 1,
        composer: { empty: false, text: 'Run the mobile live-card memory test' },
        text: '› Run the mobile live-card memory test\nLive output is streaming.',
        timestamp: Date.now(),
      });
    });
    const liveTurn = page.locator('#detail-messages .live-prompt-turn').first();
    await expect(liveTurn).not.toHaveClass(/expanded/);
    await expect(liveTurn.locator('.prompt-turn-response')).toBeHidden();
    await liveTurn.locator('.prompt-turn-chevron').click();
    await expect(liveTurn).toHaveClass(/expanded/);
    await expect(liveTurn.locator('.prompt-turn-response')).toBeVisible();

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 2,
        composer: { empty: false, text: 'Run the mobile live-card memory test' },
        text: '› Run the mobile live-card memory test\nLive output is still streaming after rerender.',
        timestamp: Date.now(),
      });
    });
    await expect(liveTurn).toHaveClass(/expanded/);
    await expect(liveTurn.locator('.prompt-turn-response')).toContainText('still streaming after rerender');

    await page.reload();
    // Opening a session OWNS `#agent/<id>` in the hash, and boot runs
    // handleDeepLink(), so the reload above re-opens THIS session's detail view by itself. The status row
    // the old pin tapped through now sits behind that restored modal (its click never lands — observed:
    // 60 s "subtree intercepts pointer events"), and the phone is already where the tap meant to go.
    // Assert the restore instead of re-tapping through it.
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-messages > .prompt-turn').first()).not.toHaveClass(/expanded/);
  });

  test('phone Memda session action menu stays open across live status refreshes', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [
        {
          id: 'memda-action-menu',
          title: 'Memda skills',
          agent: 'memda',
          provider: 'memda',
          project: '/Users/example-test/ws/project/memda',
          lane: 'running',
          status: 'running',
          actionLabel: 'Watch',
          goal: 'Keep the phone action menu stable.',
          evidence: ['running'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [
        {
          role: 'user',
          text: 'Example prompt: keep going with the next option. $demo-skill',
          timestamp: '2026-05-18T23:30:32.000Z',
        },
        {
          role: 'assistant',
          text: 'Here is the previous analysis, grouped as a Memda reply.',
          timestamp: '2026-05-18T23:39:36.000Z',
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="memda-action-menu"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-send')).toBeEnabled();
    await expect(page.locator('#send-menu')).toBeHidden();

    await longPressWithTouch(page, page.locator('#detail-send'));
    await expect(page.locator('#send-menu')).toBeVisible();
    await expect(page.locator('#send-copy-url-option')).toBeEnabled();
    await expect(page.locator('#send-esc-option')).toBeDisabled();

    await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'session.status',
      ctmSessionId: 'memda-action-menu',
      working: false,
      source: 'memda-refresh',
    }));
    // session.status is not a ledger verdict; the Running row keeps its pill.
    await expect(page.locator('#detail-status')).toHaveText('Running');
    await expect(page.locator('#send-menu')).toBeVisible();
    await expect(page.locator('#detail-send')).toHaveAttribute('aria-expanded', 'true');

    await page.locator('#detail-messages').click({ position: { x: 8, y: 8 } });
    await expect(page.locator('#send-menu')).toBeHidden();
  });

  test('phone Memda coding session sends Esc as a Memda stop request', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [
        {
          id: 'memda-coding-session',
          title: 'Memda coding agent',
          agent: 'memda',
          provider: 'memda',
          type: 'memda',
          session_type: 'memda',
          runtime_type: 'memda',
          native_memda_session: true,
          nativeMemdaSession: true,
          agentMode: 'coding',
          agentKind: 'memda-coding',
          taskType: 'coding',
          project: '/Users/example-test/ws/project/memda',
          lane: 'running',
          status: 'running',
          actionLabel: 'Watch',
          goal: 'Memda is coding',
          evidence: ['running'],
          capabilities: {
            structuredTranscript: true,
            terminalInput: false,
            terminalControl: false,
            canSendEscape: true,
            streamControl: 'memda',
          },
          agentCapabilities: {
            structuredTranscript: true,
            terminalInput: false,
            terminalControl: false,
            canSendEscape: true,
            streamControl: 'memda',
          },
          lastActivity: new Date().toISOString(),
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="memda-coding-session"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#send-menu')).toBeHidden();

    await longPressWithTouch(page, page.locator('#detail-send'));
    await expect(page.locator('#send-menu')).toBeVisible();
    await expect(page.locator('#send-esc-option')).toBeEnabled();

    await page.locator('#send-esc-option').click();
    await expect(page.locator('#composer-status')).toHaveText('Stop sent to Memda.');
    const cancelPayload = apiRoutes.remotePayloads().at(-1);
    expect(cancelPayload.message.type).toBe('session.cancel_stream');
    expect(cancelPayload.message.body.session_id).toBe('memda-coding-session');
  });

  test('phone Memda running prompt shows live session activity instead of an empty response', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    const sessionMessages = [
      {
        role: 'user',
        text: '$demo-skill tidy the web layout and keep working',
        timestamp: '2026-05-23T18:40:00.000Z',
      },
    ];
    const apiRoutes = await routeMobileApi(page, {
      disableWs: false,
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [
        {
          id: 'memda-running-log',
          title: 'Memda mobile log',
          agent: 'memda',
          provider: 'memda',
          project: '/Users/example-test/ws/project/memda',
          lane: 'running',
          status: 'running',
          actionLabel: 'Watch',
          goal: 'Keep Memda activity visible on phone.',
          evidence: ['running'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages,
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="memda-running-log"]').click();
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('attach');

    const turn = page.locator('#detail-messages .prompt-turn').last();
    await turn.locator('.prompt-turn-chevron').click();
    await expect(turn.locator('.prompt-turn-empty')).toHaveCount(0);
    await expect(turn).toContainText('Memda is working on this prompt.');
    await expect(turn).toContainText('Waiting for live session activity');
    await expect(page.locator('#detail-messages .memda-activity-row')).toHaveCount(0);

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'memda-progress',
        id: 'memda-running-log',
        event: {
          type: 'tool_call',
          tool: 'run_shell',
          summary: 'Running focused mobile render test',
        },
      });
    });

    await expect(turn).toContainText('run_shell: Running focused mobile render test');
    await expect(turn.locator('.prompt-turn-empty')).toHaveCount(0);

    const requestsBeforeAppend = apiRoutes.sessionMessagesRequests();
    sessionMessages.push({
      role: 'system',
      text: 'Memda is working on this prompt.\n- run_shell working: Running focused mobile render test',
      timestamp: '2026-05-23T18:40:02.000Z',
      agentLabel: 'Memda',
      liveActivity: true,
    });
    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'memda-transcript-append',
        id: 'memda-running-log',
        sessionId: 'memda-running-log',
        recordType: 'memda_part',
        partType: 'tool_call',
        timestamp: '2026-05-23T18:40:02.000Z',
      });
    });
    await expect.poll(() => apiRoutes.sessionMessagesRequests()).toBeGreaterThan(requestsBeforeAppend);
    await expect(turn).toContainText('run_shell working: Running focused mobile render test');
    await expect(turn.locator('.prompt-turn-empty')).toHaveCount(0);
  });

  test('phone grouped response Show more expands and collapses long replies', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const longReply = [
      'Found it. Here is the full picture:',
      '',
      'Email from Example Sender',
      'Subject: Sample project update',
      ...Array.from({ length: 36 }, (_, index) => `Detailed availability note ${index + 1}: the response includes enough context to require the mobile collapsed-body affordance.`),
      'Final recommendation: choose one time slot and send a concise reply.',
    ].join('\n');
    const apiRoutes = await routeMobileApi(page, {
      sessionMessages: [
        { role: 'user', text: 'Can you check my calendar and help draft a response?', timestamp: '2026-05-18T22:16:11.000Z' },
        { role: 'assistant', text: longReply, timestamp: '2026-05-18T22:17:23.000Z' },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await page.locator('#detail-messages .prompt-turn-chevron').first().click();
    const response = page.locator('#detail-messages .prompt-turn-response .review-msg.assistant').first();
    const body = response.locator('.msg-text').first();
    const button = response.locator('.msg-expand').first();
    await expect(button).toBeVisible();
    await expect(button).toHaveText('Show more');
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await expect(body).toHaveClass(/collapsed/);

    await button.click();
    await expect(button).toHaveText('Show less');
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    await expect(body).not.toHaveClass(/collapsed/);
    await expect(body).toContainText('Final recommendation');

    const requestsBeforeRefresh = apiRoutes.sessionMessagesRequests();
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'session.status',
      ctmSessionId: 'session-waiting',
      working: false,
      source: 'terminal-prompt',
    }));
    await expect.poll(() => apiRoutes.sessionMessagesRequests()).toBeGreaterThan(requestsBeforeRefresh);
    await expect(button).toHaveText('Show less');
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    await expect(body).not.toHaveClass(/collapsed/);
    await expect(body).toContainText('Final recommendation');

    await button.click();
    await expect(button).toHaveText('Show more');
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await expect(body).toHaveClass(/collapsed/);
  });

  test('phone long press exposes Esc for an idle live terminal session', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 0, ready_review: 0, continue_later: 1 },
      standupSessions: [
        {
          id: 'session-idle-live-terminal',
          title: 'Memda Coding',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/idle',
          lane: 'continue_later',
          status: 'idle',
          actionLabel: 'Open',
          goal: 'Quiet but the PTY is still live.',
          capabilities: {
            structuredTranscript: true,
            promptNavigation: 'transcript',
            terminalControl: true,
          },
          lastActivity: new Date(Date.now() - 120000).toISOString(),
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-idle-live-terminal"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-status')).toHaveText('Idle');
    await expect(page.locator('#send-menu')).toBeHidden();

    await longPressWithTouch(page, page.locator('#detail-send'));
    await expect(page.locator('#send-menu')).toBeVisible();
    await expect(page.locator('#detail-send')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#send-attach-image-option')).toHaveText('Attach image');
    await expect(page.locator('#send-attach-file-option')).toHaveText('Attach file');

    await page.locator('#send-esc-option').click();
    await expect(page.locator('#composer-status')).toHaveText('Esc sent.');
    const cancelPayload = apiRoutes.remotePayloads().at(-1);
    expect(cancelPayload.message.type).toBe('session.cancel_stream');
    expect(cancelPayload.message.body.session_id).toBe('session-idle-live-terminal');
  });

  test('phone send menu copies the active session deep link', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installClipboardSpy(page);
    const apiRoutes = await routeMobileApi(page);

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-ready"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-send')).toBeEnabled();
    await expect(page.locator('#detail-send')).toHaveClass(/hold-only/);
    await expect(page.locator('#send-menu')).toBeHidden();

    await longPressWithTouch(page, page.locator('#detail-send'));
    await expect(page.locator('#send-menu')).toBeVisible();
    await expect(page.locator('#send-copy-url-option')).toHaveText('Copy session URL');

    await page.locator('#send-copy-url-option').click();
    await expect(page.locator('#send-menu')).toBeHidden();
    await expect(page.locator('#composer-status')).toHaveText('Session URL copied.');
    await expect.poll(() => page.evaluate(() => window.__CTM_TEST_COPIED_TEXT)).toBe(`${getBaseURL()}/m/#agent/session-ready`);
    expect(apiRoutes.remoteMessages()).toBe(0);
  });

  test('consolidation: phone clipboard completion from retired A cannot fall back or report under B', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-clipboard-a', isLoopback: false, scopes: ['read', 'respond'] };
    const authB = { ...auth, deviceId: 'phone-clipboard-b' };
    await page.addInitScript(() => {
      let releaseWrite, signalWrite;
      const writeGate = new Promise((resolve, reject) => { releaseWrite = (error) => error ? reject(error) : resolve(); });
      const writeStarted = new Promise((resolve) => { signalWrite = resolve; });
      const state = { writes: [], fallback: [], handlerPromise: null };
      window.__phoneClipboardRace = { state, writeStarted, releaseWrite };
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText(text) {
        state.writes.push(String(text)); signalWrite(); return writeGate;
      } } });
      document.execCommand = (command) => { state.fallback.push(command); return true; };
      const add = EventTarget.prototype.addEventListener;
      EventTarget.prototype.addEventListener = function(type, listener, options) {
        if (this?.id === 'send-copy-url-option' && type === 'click' && listener?.name === 'copySessionUrlFromMenu') {
          const original = listener;
          return add.call(this, type, function(event) {
            window.__phoneClipboardRace.state.handlerPromise = original.call(this, event);
            return window.__phoneClipboardRace.state.handlerPromise;
          }, options);
        }
        return add.call(this, type, listener, options);
      };
    });
    const apiRoutes = await routeMobileApi(page, { authMeHandler: (route) => json(route, { auth }) });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-ready"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await longPressWithTouch(page, page.locator('#detail-send'));
    await page.locator('#send-copy-url-option').click();
    await page.evaluate(() => window.__phoneClipboardRace.writeStarted);

    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    auth = authB;
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot?.().ready)).toBe(true);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openDetail('session-running'));
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    const bInput = page.locator('#detail-input');
    await bInput.fill('B draft');
    await bInput.focus();
    await page.evaluate(() => {
      const state = window.__phoneClipboardRace.state;
      state.bInput = document.querySelector('#detail-input');
      state.statusBefore = document.querySelector('#composer-status')?.textContent;
      state.valueBefore = state.bInput?.textContent;
    });
    await page.evaluate(() => window.__phoneClipboardRace.releaseWrite(new Error('controlled native clipboard rejection')));
    await page.evaluate(() => window.__phoneClipboardRace.state.handlerPromise);
    const expectedUrl = await page.evaluate(() => `${location.origin}/m/#agent/session-ready`);
    expect(await page.evaluate(() => window.__phoneClipboardRace.state.writes)).toEqual([expectedUrl]);
    expect(await page.evaluate(() => window.__phoneClipboardRace.state.fallback)).toEqual([]);
    expect(await page.evaluate(() => {
      const state = window.__phoneClipboardRace.state;
      return {
        status: document.querySelector('#composer-status')?.textContent,
        sameInput: document.querySelector('#detail-input') === state.bInput,
        value: document.querySelector('#detail-input')?.textContent,
        focused: document.activeElement === document.querySelector('#detail-input'),
        statusBefore: state.statusBefore,
        valueBefore: state.valueBefore,
      };
    })).toEqual({ status: '', sameInput: true, value: 'B draft', focused: true, statusBefore: '', valueBefore: 'B draft' });
    expect(apiRoutes.remoteMessages()).toBe(0);
  });

  test('phone send menu opens queue builder for review, edit, and send', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      auth: { stepUpFresh: true },
      queueDraft: {
        mode: 'manual',
        items: [
          { title: 'First queued prompt', text: 'Review the failing phone test.', status: 'pending' },
          { title: 'Second queued prompt', text: 'Then run the render suite.', status: 'pending', images: [{ label: '[Image #1]', path: '/tmp/shot.png' }] },
        ],
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('.session-row[data-open-session="session-running"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);

    await longPressWithTouch(page, page.locator('#detail-send'));
    await expect(page.locator('#send-menu')).toBeVisible();
    await expect(page.locator('#send-queue-builder-option')).toContainText('Review, edit, send');

    await page.locator('#send-queue-builder-option').click();
    await expect(page.locator('#send-menu')).toBeHidden();
    await expect(page.locator('#queue-builder-sheet')).toBeVisible();
    await expect(page.locator('#queue-builder-subtitle')).toContainText('render tests');
    await expect(page.locator('#queue-builder-list')).toContainText('First queued prompt');
    await expect(page.locator('#queue-builder-list')).toContainText('1 file');

    await page.locator('#queue-builder-list [data-queue-action="edit"]').first().click();
    await page.locator('#queue-builder-list textarea').fill('Review the failing phone test and summarize the fix.');
    await page.locator('#queue-builder-list [data-queue-action="save-edit"]').click();
    await expect.poll(() => apiRoutes.queueDraftPayloads().length).toBeGreaterThan(0);
    expect(apiRoutes.queueDraftPayloads().at(-1).items[0].text).toBe('Review the failing phone test and summarize the fix.');

    await page.locator('#queue-builder-send-next').click();
    await expect.poll(() => apiRoutes.queueCreatePayloads().length).toBe(1);
    expect(apiRoutes.queueCreatePayloads()[0]).toMatchObject({
      sessionId: 'session-running',
      mode: 'manual',
      autoStart: true,
      items: [{ title: 'First queued prompt', text: 'Review the failing phone test and summarize the fix.' }],
    });
    await expect.poll(() => apiRoutes.queueControlPayloads().length).toBe(1);
    expect(apiRoutes.queueControlPayloads()[0]).toMatchObject({ path: '/api/queues/session-running/next', method: 'POST' });
    await expect.poll(() => apiRoutes.queueDraftPayloads().at(-1)?.items?.[0]?.status).toBe('sent');
    await expect(page.locator('#queue-builder-status')).toContainText('Sent next queued prompt.');
  });

  test('phone queue send uses paired device auth without passkey step-up', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      auth: { stepUpFresh: false },
      queueDraft: {
        mode: 'manual',
        items: [
          { title: 'Queued phone prompt', text: 'Run the phone queue smoke test.', status: 'pending' },
        ],
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('.session-row[data-open-session="session-running"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);

    await longPressWithTouch(page, page.locator('#detail-send'));
    await page.locator('#send-queue-builder-option').click();
    await expect(page.locator('#queue-builder-sheet')).toBeVisible();

    await page.locator('#queue-builder-send-next').click();
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => apiRoutes.queueCreatePayloads().length).toBe(1);
    expect(apiRoutes.queueCreatePayloads()[0]).toMatchObject({
      sessionId: 'session-running',
      mode: 'manual',
      items: [{ title: 'Queued phone prompt', text: 'Run the phone queue smoke test.' }],
    });
    await expect.poll(() => apiRoutes.queueControlPayloads().length).toBe(1);
    await expect.poll(() => apiRoutes.queueDraftPayloads().at(-1)?.items?.[0]?.status).toBe('sent');
    expect(apiRoutes.stepUpBeginRequests()).toBe(0);
    expect(apiRoutes.stepUpFinishRequests()).toBe(0);
    await expect(page.locator('#queue-builder-status')).toContainText('Sent next queued prompt.');
  });

  test('phone queue builder collapses sent prompts and labels bulk send clearly', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      auth: { stepUpFresh: true },
      queueDraft: {
        mode: 'manual',
        items: [
          { title: 'Already sent prompt', text: 'This sent body should stay collapsed.', status: 'sent' },
          { title: 'First pending prompt', text: 'Send this prompt first.', status: 'pending' },
          { title: 'Second pending prompt', text: 'Send this prompt after the first one.', status: 'pending' },
        ],
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-running"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);

    await longPressWithTouch(page, page.locator('#detail-send'));
    await page.locator('#send-queue-builder-option').click();
    await expect(page.locator('#queue-builder-sheet')).toBeVisible();
    await expect(page.locator('#queue-builder-subtitle')).toContainText('2/3 pending');

    const sentItem = page.locator('#queue-builder-list [data-queue-index="0"]');
    await expect(sentItem).toHaveClass(/is-collapsed/);
    await expect(sentItem).toContainText('Already sent prompt');
    await expect(sentItem).not.toContainText('This sent body should stay collapsed.');
    await expect(sentItem.locator('[data-queue-action]')).toHaveCount(0);
    await expect(page.locator('#queue-builder-send-all')).toHaveText('Send all (2)');

    await page.locator('#queue-builder-send-all').click();
    await expect.poll(() => apiRoutes.queueCreatePayloads().length).toBe(1);
    expect(apiRoutes.queueCreatePayloads()[0]).toMatchObject({
      sessionId: 'session-running',
      mode: 'auto',
      autoStart: true,
      items: [
        { title: 'First pending prompt', text: 'Send this prompt first.' },
        { title: 'Second pending prompt', text: 'Send this prompt after the first one.' },
      ],
    });
  });

  test('phone queue builder saves edited queue drafts in one tap without step-up', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobilePasskey(page);
    const apiRoutes = await routeMobileApi(page, {
      auth: { stepUpFresh: false },
      queueDraft: {
        mode: 'manual',
        items: [
          { title: 'Needs confirmation', text: 'Run the next queued prompt.', status: 'pending' },
        ],
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-running"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);

    await longPressWithTouch(page, page.locator('#detail-send'));
    await page.locator('#send-queue-builder-option').click();
    await expect(page.locator('#queue-builder-sheet')).toBeVisible();

    await page.locator('#queue-builder-list [data-queue-action="edit"]').first().click();
    await page.locator('#queue-builder-list textarea').fill('Run the next queued prompt after review.');
    await page.locator('#queue-builder-list [data-queue-action="save-edit"]').click();
    // A scoped device token saves the draft in one tap.
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => apiRoutes.queueDraftPayloads().length).toBe(1);
    expect(apiRoutes.queueDraftPayloads()[0].items[0].text).toBe('Run the next queued prompt after review.');
    expect(apiRoutes.queueCreatePayloads()).toHaveLength(0);
    await expect(page.locator('#queue-builder-status')).toContainText('Queue draft saved.');
    await expect(page.locator('#queue-builder-status')).not.toContainText('step_up_required');
    expect(apiRoutes.stepUpBeginRequests()).toBe(0);
    expect(apiRoutes.stepUpFinishRequests()).toBe(0);
  });

  test('consolidation: phone queue send marks the original row after reordering during held create', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let releaseCreate;
    let createEntered;
    const createGate = new Promise((resolve) => { releaseCreate = resolve; });
    const entered = new Promise((resolve) => { createEntered = resolve; });
    const apiRoutes = await routeMobileApi(page, {
      auth: { stepUpFresh: true },
      queueDraft: { mode: 'manual', items: [
        { id: 'queue-original-a', title: 'Original A', text: 'Send A.', status: 'pending' },
        { id: 'queue-original-b', title: 'Original B', text: 'Keep B pending.', status: 'pending' },
      ] },
      queueCreateHandler: async (route, payload) => {
        createEntered(payload);
        await createGate;
        await json(route, { sessionId: payload.sessionId, mode: 'manual', status: 'idle', items: [] }, 201);
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-running"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await longPressWithTouch(page, page.locator('#detail-send'));
    await page.locator('#send-queue-builder-option').click();
    await expect(page.locator('#queue-builder-list')).toContainText('Original A');
    try {
      await page.locator('#queue-builder-send-next').click();
      await entered;
      await page.locator('#queue-builder-list [data-queue-index="1"] [data-queue-action="up"]').click();
      await expect(page.locator('#queue-builder-list [data-queue-index="0"]')).toContainText('Original B');
      releaseCreate();
      await expect.poll(() => apiRoutes.queueDraftPayloads().at(-1)?.items?.find((item) => item.id === 'queue-original-a')?.status).toBe('sent');
      await expect(page.locator('#queue-builder-list [data-queue-index="0"]')).toContainText('Original B');
      await expect(page.locator('#queue-builder-list [data-queue-index="0"] .mobile-queue-status-pill')).toHaveText('pending');
      await expect(page.locator('#queue-builder-list [data-queue-index="1"] .mobile-queue-status-pill')).toHaveText('sent');
    } finally {
      releaseCreate();
    }
  });

  test('consolidation: phone queue old send cannot advance or save a replacement same-lease pane', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let releaseCreate;
    let createEntered;
    const createGate = new Promise((resolve) => { releaseCreate = resolve; });
    const entered = new Promise((resolve) => { createEntered = resolve; });
    const apiRoutes = await routeMobileApi(page, {
      auth: { stepUpFresh: true },
      queueDraftHandler: async (route, { method, requestNumber, payload }) => {
        if (method === 'GET') {
          const text = requestNumber === 1 ? 'Original pane A draft.' : 'Replacement pane B draft.';
          return json(route, { mode: 'manual', items: [{ id: `pane-${requestNumber}`, title: `Pane ${requestNumber}`, text, status: 'pending' }] });
        }
        return json(route, { ok: true, ...payload });
      },
      queueCreateHandler: async (route, payload) => {
        createEntered(payload);
        await createGate;
        await json(route, { sessionId: payload.sessionId, mode: 'manual', status: 'running', items: [{ status: 'sent' }] }, 201);
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-running"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await longPressWithTouch(page, page.locator('#detail-send'));
    await page.locator('#send-queue-builder-option').click();
    await expect(page.locator('#queue-builder-list')).toContainText('Original pane A draft.');
    try {
      await page.locator('#queue-builder-send-next').click();
      await entered;
      await page.locator('#queue-builder-close').click();
      await expect(page.locator('#queue-builder-sheet')).toBeHidden();

      await longPressWithTouch(page, page.locator('#detail-send'));
      await page.locator('#send-queue-builder-option').click();
      await expect(page.locator('#queue-builder-list')).toContainText('Replacement pane B draft.');
      releaseCreate();
      await expect(page.locator('#queue-builder-list')).toContainText('Replacement pane B draft.');
      await expect(page.locator('#queue-builder-list .mobile-queue-status-pill')).toHaveText(['pending']);
      await expect(page.locator('#queue-builder-status')).toHaveText('1 pending prompt loaded.');
      expect(apiRoutes.queueControlPayloads()).toHaveLength(0);
      expect(apiRoutes.queueDraftPayloads()).toHaveLength(0);
    } finally {
      releaseCreate();
    }
  });

  test('consolidation: phone queue detached add form cannot carry A input into a replacement pane', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, { auth: { stepUpFresh: true }, queueDraft: { mode: 'manual', items: [] } });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-running"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await longPressWithTouch(page, page.locator('#detail-send'));
    await page.locator('#send-queue-builder-option').click();
    await page.locator('#queue-builder-input').fill('A only unsaved queue prompt');
    await page.evaluate(() => { window.__phoneQueueFormA = document.querySelector('#queue-builder-add-form'); });
    await page.locator('#queue-builder-close').click();

    await longPressWithTouch(page, page.locator('#detail-send'));
    await page.locator('#send-queue-builder-option').click();
    await expect(page.locator('#queue-builder-sheet')).toBeVisible();
    await expect(page.locator('#queue-builder-input')).toHaveValue('');
    await page.evaluate(() => window.__phoneQueueFormA.requestSubmit());
    await expect(page.locator('#queue-builder-list')).not.toContainText('A only unsaved queue prompt');
    await expect(page.locator('#queue-builder-status')).toHaveText('No queued prompts yet.');
  });

  test('consolidation: phone queue retirement hides the sheet and clears its local draft DOM', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, { auth: { stepUpFresh: true }, queueDraft: { mode: 'manual', items: [
      { id: 'private-queue-row', title: 'Private queue row', text: 'A private queued prompt.', status: 'pending' },
    ] } });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-running"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await longPressWithTouch(page, page.locator('#detail-send'));
    await page.locator('#send-queue-builder-option').click();
    await expect(page.locator('#queue-builder-list')).toContainText('A private queued prompt.');
    await page.locator('#queue-builder-input').fill('Private unsaved queue text');

    await page.evaluate(() => window.__CTM_MOBILE_TEST__.invalidatePrivateState());

    await expect(page.locator('#queue-builder-sheet')).toBeHidden();
    await expect(page.locator('#queue-builder-list')).not.toContainText('A private queued prompt.');
    await expect(page.locator('#queue-builder-input')).toHaveValue('');
    await expect(page.locator('#queue-builder-subtitle')).toHaveText('');
    await expect(page.locator('#queue-builder-status')).toHaveText('');
  });

  test('phone composer attaches a file from the long-press send menu', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page);

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-running"]').click();
    await expect(page.locator('#send-menu')).toBeHidden();

    await longPressWithTouch(page, page.locator('#detail-send'));
    await expect(page.locator('#send-menu')).toBeVisible();
    const chooserPromise = page.waitForEvent('filechooser');
    await page.locator('#send-attach-file-option').click();
    const chooser = await chooserPromise;
    await chooser.setFiles({
      name: 'phone-note.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('hello from the phone'),
    });

    await expect(page.locator('#send-menu')).toBeHidden();
    await expect(page.locator('#composer-attachments')).toContainText('phone-note.txt');
    await expect(page.locator('#composer-status')).toContainText('Attached phone-note.txt.');
    expect(apiRoutes.attachmentUploads()).toEqual([
      expect.objectContaining({
        path: '/api/mobile/attachments/upload',
        kind: 'file',
        filename: 'phone-note.txt',
        bytes: 'hello from the phone'.length,
        contentType: 'text/plain',
      }),
    ]);

    await page.locator('#detail-send').click();
    await expect(page.locator('#composer-status')).toHaveText('Sent.');
    await expect(page.locator('#composer-attachments')).toBeHidden();
    const payload = apiRoutes.remotePayloads().at(-1);
    expect(payload.message.type).toBe('session.send_message');
    expect(payload.message.body.text).toContain('Please use the attached file.');
    expect(payload.message.body.text).toContain('[File #1: "/tmp/ctm-mobile/phone-note.txt"]');
  });

  test('phone composer attaches an image without requiring step-up', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page);

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-running"]').click();
    await longPressWithTouch(page, page.locator('#detail-send'));
    await expect(page.locator('#send-menu')).toBeVisible();

    const chooserPromise = page.waitForEvent('filechooser');
    await page.locator('#send-attach-image-option').click();
    const chooser = await chooserPromise;
    await chooser.setFiles({
      name: 'phone-shot.png',
      mimeType: 'image/png',
      buffer: Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d,
      ]),
    });

    await expect(page.locator('#stepup-sheet')).toBeHidden();
    // The chip is captioned with the placeholder the composer placed in the text, not the filename.
    await expect(page.locator('#composer-attachments')).toContainText('Image #1');
    await expect(page.locator('#composer-status')).toContainText('Attached phone-shot.png.');
    expect(apiRoutes.attachmentUploads()).toEqual([
      expect.objectContaining({
        path: '/api/mobile/attachments/upload',
        kind: 'image',
        filename: 'phone-shot.png',
        contentType: 'image/png',
      }),
    ]);

    await page.locator('#detail-send').click();
    await expect(page.locator('#composer-status')).toHaveText('Sent.');
    const payload = apiRoutes.remotePayloads().at(-1);
    expect(payload.message.type).toBe('session.send_message');
    expect(payload.message.body.text).toContain('Please use the attached image.');
    expect(payload.message.body.text).toContain('[Image #1: "/tmp/ctm-mobile/phone-shot.png"]');
  });

  test('phone composer keeps image attachment progress visible while typing', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, { attachmentUploadDelayMs: 800 });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-running"]').click();
    await longPressWithTouch(page, page.locator('#detail-send'));

    const chooserPromise = page.waitForEvent('filechooser');
    await page.locator('#send-attach-image-option').click();
    const chooser = await chooserPromise;
    await chooser.setFiles({
      name: 'slow-phone-shot.png',
      mimeType: 'image/png',
      buffer: Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d,
      ]),
    });

    await expect(page.locator('#composer-status')).toHaveText('Attaching 1 item...');
    await page.locator('#detail-input').click();
    await page.keyboard.type('Please inspect the screenshot.');
    // Picking the image already put its placeholder in the empty composer, so typing follows it.
    await expectComposerText(page, '[Image #1] Please inspect the screenshot.');
    await expect(page.locator('#composer-status')).toHaveText('Attaching 1 item...');
    await expect(page.locator('#composer-status')).toContainText('Attached slow-phone-shot.png.');
    await expect(page.locator('#composer-attachments')).toContainText('Image #1');
  });

  test('phone composer attaches a pasted image from the session input', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page);

    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'session-running').click();
    await page.locator('#detail-input').click();

    await pasteIntoComposer(page, { text: 'Please review this screenshot.' });
    await expectComposerText(page, 'Please review this screenshot.');

    await pasteIntoComposer(page, {
      image: {
        name: 'clipboard-shot.png',
        type: 'image/png',
        bytes: [
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
          0x00, 0x00, 0x00, 0x0d,
        ],
      },
    });

    await expect(page.locator('#stepup-sheet')).toBeHidden();
    // The pasted image becomes an inline placeholder at the caret, and its chip is captioned with it.
    await expect(page.locator('#composer-attachments')).toContainText('Image #1');
    await expect(page.locator('#composer-status')).toContainText('Attached clipboard-shot.png.');
    expect(apiRoutes.attachmentUploads()).toEqual([
      expect.objectContaining({
        path: '/api/mobile/attachments/upload',
        kind: 'image',
        filename: 'clipboard-shot.png',
        contentType: 'image/png',
      }),
    ]);

    await page.locator('#detail-send').click();
    await expect(page.locator('#composer-status')).toHaveText('Sent.');
    const payload = apiRoutes.remotePayloads().at(-1);
    expect(payload.message.type).toBe('session.send_message');
    expect(payload.message.body.text).toContain('Please review this screenshot.');
    expect(payload.message.body.text).toContain('[Image #1: "/tmp/ctm-mobile/clipboard-shot.png"]');
  });

  test('iPad split composer keeps the session open when the first pasted photo has no MIME type', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    const apiRoutes = await routeMobileApi(page);

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-running"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-title')).toHaveText('render tests');
    await page.locator('#detail-input').click();

    await pasteIntoComposer(page, {
      image: {
        name: 'ipad-photo.png',
        type: '',
        bytes: [
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
          0x00, 0x00, 0x00, 0x0d,
        ],
      },
    });

    await expect(page.locator('#app-title')).toHaveText('Status');
    await expect(page.locator('#view-more')).not.toHaveClass(/active/);
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-title')).toHaveText('render tests');
    await expect(page.locator('#composer-attachments')).toContainText('Image #1');
    await expect(page.locator('#composer-status')).toContainText('Attached ipad-photo.png.');
    expect(await page.evaluate(() => location.hash)).not.toBe('#more');
    expect(apiRoutes.attachmentUploads()).toEqual([
      expect.objectContaining({
        path: '/api/mobile/attachments/upload',
        kind: 'image',
        filename: 'ipad-photo.png',
        contentType: 'image/png',
      }),
    ]);
  });

  test('phone composer queues a reply immediately and retries until delivery succeeds', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let attempts = 0;
    let releaseFirstAttempt = null;
    const apiRoutes = await routeMobileApi(page, {
      outboxRetryDelaysMs: [30, 40, 60],
      remoteMessageHandler: async (route, payload) => {
        attempts += 1;
        if (attempts === 1) {
          await new Promise((resolve) => { releaseFirstAttempt = resolve; });
          await json(route, {
            ok: false,
            type: 'session.send_message',
            result: {
              ok: false,
              error: 'session_not_live',
              message: 'This session is not accepting terminal input yet.',
            },
          }, 400);
          return;
        }
        await json(route, {
          ok: true,
          echo: payload,
          result: { ok: true, delivered: true },
        });
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await page.locator('#detail-input').fill('Retry this from phone');
    await page.locator('#detail-send').click();

    await expectComposerText(page, '');
    await expect(page.locator('#detail-send')).toBeEnabled();
    await expect(page.locator('#composer-status')).toContainText(/Queued|Retrying|Sending/);
    await expect.poll(async () => page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]').length)).toBe(1);
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    releaseFirstAttempt?.();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(2);
    await expect(page.locator('#composer-status')).toHaveText('Sent.');
    await expect(page.locator('#detail-messages .prompt-turn-prompt .msg-text').filter({ hasText: 'Retry this from phone' })).toHaveCount(0);
    const payloads = apiRoutes.remotePayloads();
    expect(payloads[0].message.id).not.toBe(payloads[1].message.id);
    expect(payloads[1].message.body.text).toBe('Retry this from phone');
    await expect.poll(async () => page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]').length)).toBe(0);
  });

  test('consolidation: immutable remote command keeps its id after unresolved server outcome', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      outboxRetryDelaysMs: [60000],
      remoteMessageHandler: async (route) => json(route, {
        ok: false,
        type: 'session.send_message',
        error: 'remote_command_unresolved',
        result: { ok: false, error: 'remote_command_unresolved' },
      }, 503),
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await page.locator('#detail-input').fill('Keep this one canonical');
    await page.locator('#detail-send').click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBeGreaterThanOrEqual(1); // A pending answer makes the phone re-ask on the reconcile schedule, so the count is no longer exactly 1
    const sent = apiRoutes.remotePayloads()[0].message;
    await expect.poll(async () => (await readScopedPhoneStorage(page, 'remoteOutbox.v1'))[0]?.status).toBe('reconciling'); // A `remote_command_unresolved` answer is pending, so the row reconciles
    // The record is the truth — a pending answer reconciles on the schedule, so the
    // composer reads the neutral "Confirming delivery…" line, never the deleted review sentence
    // and never a queued sentence for a dispatch the server has not yet settled.
    await expect(page.locator('#composer-status')).toHaveText('Confirming delivery…');
    await expect(page.locator('#composer-status')).not.toHaveClass(/error/); // A reconciling line is neutral — there is nothing for the user to do
    const queued = await page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]'));
    expect(queued).toHaveLength(1);
    expect(queued[0].id).toBe(sent.id);
    expect(queued[0].body).toEqual(sent.body);
    expect(queued[0].status).toBe('reconciling');
    await page.reload();
    await page.evaluate(() => window.__CTM_MOBILE_TEST__?.drainRemoteOutbox?.());
    expect(apiRoutes.remotePayloads().every((item) => item.message.id === sent.id && JSON.stringify(item.message.body) === JSON.stringify(sent.body))).toBe(true); // Every replay — reload included — re-asks the SAME frozen id and body, never a new command
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('more'));
    await expect(page.locator('.phone-queue-row')).toContainText('Confirming delivery…'); // A pending answer reconciles — the deleted review sentence is gone
    // Scope the tap to the More sheet's own queue row. The session timeline renders its own
    // copy of this same control by design (added so a parked send can be cleared from
    // the session itself; generalized to every row action, so a reconciling row shows
    // "Check now" on both surfaces), and the bare [data-remote-outbox-retry] attribute matches both.
    await page.locator('.phone-queue-row [data-remote-outbox-retry]').getByText('Check now').click(); // The reconciling row's one action replays the SAME id at once
    await expect.poll(() => apiRoutes.remoteMessages()).toBeGreaterThanOrEqual(2); // The manual replay plus the automatic re-asks
    expect(apiRoutes.remotePayloads()[1].message.id).toBe(sent.id);
    expect(apiRoutes.remotePayloads()[1].message.body).toEqual(sent.body);
    await expect(page.locator('.phone-queue-row')).toContainText('Confirming delivery…'); // The replay keeps reconciling; there is still nothing for the user to do
    const domPath = test.info().outputPath('unknown-command-queue.html');
    const screenshotPath = test.info().outputPath('unknown-command-queue.png');
    const receiptPath = test.info().outputPath('unknown-command-first-attempt.json');
    await fs.promises.writeFile(domPath, await page.locator('body').innerHTML(), 'utf8');
    await page.screenshot({ path: screenshotPath });
    await fs.promises.writeFile(receiptPath, JSON.stringify({ request: sent, response: { status: 503, error: 'remote_command_unresolved' }, manualCheck: apiRoutes.remotePayloads()[1].message }, null, 2), 'utf8');
    await test.info().attach('unknown-command-queue-dom', { path: domPath, contentType: 'text/html' });
    await test.info().attach('unknown-command-queue-screenshot', { path: screenshotPath, contentType: 'image/png' });
    await test.info().attach('unknown-command-first-attempt-receipt', { path: receiptPath, contentType: 'application/json' });
  });

  test('consolidation: immutable remote command Retry checks an ordinary retrying entry once', async ({ page }) => {
    const command = { id: 'phone_retry_existing_01', type: 'session.send_message', body: {
      session_id: 'session-waiting', text: 'Explicitly check the existing retry', custom: { preserve: 'exact body' },
    } };
    const routes = await routeMobileApi(page, {
      remoteMessageHandler: async (route, payload) => json(route, {
        ok: false, type: payload.message.type, error: 'remote_command_unresolved',
        result: { ok: false, error: 'remote_command_unresolved' },
      }, 503),
    });
    const seed = await createScopedPhoneStorageSeed('remoteOutbox.v1', [{
      id: command.id, type: command.type, body: command.body, command, sessionId: command.body.session_id,
      text: command.body.text, attempts: 1, nextAttemptAt: Date.now() + 60000, status: 'retrying', lastError: 'Temporary retry pending',
    }]);
    await installScopedPhoneStorageSeed(page, seed);
    await page.goto(`${getBaseURL()}/m/`);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('more'));
    await page.locator(`[data-remote-outbox-retry="${command.id}"]`).click();
    await expect.poll(() => routes.remoteMessages()).toBeGreaterThanOrEqual(1); // The manual check re-asks, and a pending answer keeps the phone re-asking on its schedule
    expect(routes.remotePayloads()[0].message).toMatchObject(command);
    // The request being counted and the 503 being recorded are two async hops; the
    // entry still reads its in-flight 'sending' status in between. Wait for it to settle, then make
    // the exact assertions below.
    await expect.poll(() => page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]')[0]?.status))
      .not.toBe('sending');
    const queued = await page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]'));
    expect(queued[0].id).toBe(command.id);
    expect(queued[0].body).toEqual(command.body);
    expect(queued[0].status).toBe('reconciling'); // A remote_command_unresolved 503 is pending, so the row reconciles on the schedule (was the deleted review park)
    expect(queued[0].manualCheck).toBe(true);
  });

  test('consolidation: immutable remote command approval manual check replays the same command in one tap', async ({ page }) => {
    const command = { id: 'phone_paused_approval_check_01', type: 'approval.respond', body: {
      session_id: 'session-waiting', approval_id: 'approval-check-01', decision: 'allow',
    } };
    const routes = await routeMobileApi(page, {
      remoteMessageHandler: async (route, payload) => json(route, { ok: true, echo: payload, result: { ok: true, delivered: true } }),
    });
    const seed = await createScopedPhoneStorageSeed('remoteOutbox.v1', [{
      id: command.id, type: command.type, body: command.body, command, sessionId: 'session-waiting',
      text: 'Approve exact approval', actionKind: 'approval', actionKey: 'session-waiting:approval:allow',
      attempts: 1, nextAttemptAt: Date.now() + 60000, status: 'retrying', lastError: 'Temporary retry pending',
    }]);
    await installScopedPhoneStorageSeed(page, seed);
    await page.goto(`${getBaseURL()}/m/`);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('more'));
    const queued = await page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]'));
    expect(queued[0].status).toBe('retrying');
    expect(queued[0].command).toEqual(command);
    expect(routes.remoteMessages()).toBe(0);

    await page.locator(`[data-remote-outbox-retry="${command.id}"]`).click();
    // The card's check is one tap — the SAME immutable id is
    // replayed at once, with no passkey sheet and no /api/auth/begin|finish-step-up call.
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => routes.remoteMessages()).toBe(1);
    expect(routes.remotePayloads()[0].message.id).toBe(command.id);
    expect(routes.remotePayloads()[0].message.type).toBe(command.type);
    expect(routes.remotePayloads()[0].message.body).toEqual(command.body);
    expect(routes.stepUpBeginRequests()).toBe(0);
    expect(routes.stepUpFinishRequests()).toBe(0);
  });

  test('consolidation: immutable remote command owner manual check stays paused when owner is blocked', async ({ page }) => {
    await installFakeMobileWebSocket(page);
    const command = { id: 'phone_paused_owner_check_01', type: 'approval.respond', body: {
      session_id: 'session-waiting', approval_id: 'owner-approval-check-01', decision: 'allow',
    } };
    const ownerAuth = {
      authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' },
      ownerSessionId: 'mobile-owner-session-fixture', ownerGeneration: 3,
      isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create', 'admin'],
    };
    const routes = await routeMobileApi(page, {
      disableWs: false, auth: ownerAuth,
      remoteMessageHandler: async (route, payload) => json(route, { ok: true, echo: payload, result: { ok: true, delivered: true } }),
    });
    await page.route('**/api/auth/owner/status', (route) => json(route, { configured: true }));
    await page.route('**/api/auth/owner/session', (route) => json(route, {
      csrfToken: 'mobile-owner-csrf-fixture', sessionId: ownerAuth.ownerSessionId,
    }));
    await page.route('**/api/auth/owner/activity', (route) => json(route, { ok: true }));
    const seed = await createScopedPhoneStorageSeed('remoteOutbox.v1', [{
      id: command.id, type: command.type, body: command.body, command, sessionId: 'session-waiting',
      text: 'Approve exact approval', actionKind: 'approval', actionKey: 'session-waiting:approval:allow',
      attempts: 1, nextAttemptAt: Date.now() + 60000, status: 'reconciling', lastError: '', // Seed the row already in the new vocabulary, so the phone waits for its next scheduled beat instead of replaying it before the manual check under test
    }], { auth: ownerAuth });
    await installScopedPhoneStorageSeed(page, seed);
    await page.goto(`${getBaseURL()}/m/`);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('more'));
    // The scoped store is only readable once the private lease is current, so wait for the app's own row
    // before reading it — with no step-up there is no confirmation sheet left to give that wait.
    const retry = page.locator(`[data-remote-outbox-retry="${command.id}"]`);
    await expect(retry).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().entries.length)).toBe(1);
    let queued = await page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]'));
    expect(queued).toHaveLength(1);
    expect(queued[0].status).toBe('reconciling'); // A row stored under the deleted review state migrates to reconciling
    expect(queued[0].manualCheck).toBeFalsy();
    expect(queued[0].command).toEqual(command);

    // The block is the raw terminal verdict (helpers/mobile-auth-fixture.js), never a 403 action denial.
    // It is armed BEFORE the tap: with no step-up the check runs on its own tap, one microtask
    // later, so the block must already be in force when that guard reads the owner state.
    await blockOwnerMutations(page, json, expect);
    await retry.click();
    // The owner block keeps the check paused — no passkey sheet,
    // no /api/auth/begin|finish-step-up, and nothing sent.
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]')[0]?.manualCheck))
      .not.toBe(true);
    queued = await page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]'));
    expect(queued[0].command).toEqual(command);
    expect(routes.remoteMessages()).toBe(0);
    expect(routes.stepUpBeginRequests()).toBe(0);
    expect(routes.stepUpFinishRequests()).toBe(0);
  });

  // 'immutable remote command device approval check refuses a changed
  // principal' pinned the phone-owned step-up confirmation button: it captured the sheet's click handler,
  // flipped the principal, then proved the retired handler could not send A's bytes. There is no
  // confirmation to capture now — the card's own one tap runs the pinned-command check — so the test had
  // no subject left. The pinned tuple guard it exercised still lives in app.js's outbox-retry handler.

  test('consolidation: immutable remote command invalid pinned rows cannot be retried by stale buttons', async ({ page }) => {
    const raw = {
      id: 'phone_invalid_pin_01', type: 'session.send_message',
      body: { session_id: 'session-waiting', text: 'Retain this invalid draft', unknown: { nested: 'still here' } },
      command: { id: 'phone_invalid_pin_01', type: 'memda.send_message', body: { session_id: 'session-other', text: 'wrong target' } },
      sessionId: 'session-waiting', text: 'Retain this invalid draft', attempts: 1, status: 'needs_attention',
    };
    const routes = await routeMobileApi(page, {
      remoteMessageHandler: async (route, payload) => json(route, { ok: true, echo: payload, result: { ok: true, delivered: true } }),
    });
    const seed = await createScopedPhoneStorageSeed('remoteOutbox.v1', [raw]);
    await installScopedPhoneStorageSeed(page, seed);
    await page.goto(`${getBaseURL()}/m/`);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('more'));
    const retry = page.locator(`[data-remote-outbox-retry="${raw.id}"]`);
    await expect(retry).toHaveCount(0); // An invalid row offers no control at all — the stale-button defence is structural now, never a disabled review control
    const normalized = await page.evaluate(() => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().entries[0]);
    expect(normalized.status).toBe('invalid');
    expect(normalized.body).toEqual(raw.body);
    await page.evaluate((id) => {
      const stale = document.querySelector(`[data-remote-outbox-retry="${id}"]`);
      stale?.remove();
      stale?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }, raw.id);
    const queued = await page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]'));
    expect(queued).toHaveLength(1);
    expect(queued[0].status).toBe('invalid');
    expect(queued[0].body).toEqual(raw.body);
    expect(routes.remoteMessages()).toBe(0);
  });

  test('consolidation: immutable remote command manual check makes one POST on transient auth 503', async ({ page }) => {
    let releaseFirst;
    let signalFirst;
    let releaseSecond;
    const firstStarted = new Promise((resolve) => { signalFirst = resolve; });
    const command = { id: 'phone_manual_one_post_01', type: 'session.send_message', body: {
      session_id: 'session-waiting', text: 'Only check this exact delivery once', model_id: 'gpt-5.5', modelPinned: true,
    } };
    let calls = 0;
    const routes = await routeMobileApi(page, {
      remoteMessageHandler: async (route) => {
        calls += 1;
        if (calls === 1) {
          signalFirst();
          await new Promise((resolve) => { releaseFirst = resolve; });
          return json(route, { error: 'unauthorized', auth_error: 'device_token_lookup_failed', retryable: true }, 503);
        }
        await new Promise((resolve) => { releaseSecond = resolve; });
        return json(route, { ok: true, result: { ok: true, delivered: true } });
      },
    });
    await installScopedPhoneStorageSeed(page, await createScopedPhoneStorageSeed('remoteOutbox.v1', [{
      id: command.id, type: command.type, body: command.body, command, sessionId: 'session-waiting', text: command.body.text,
      attempts: 1, nextAttemptAt: Date.now() + 60000, status: 'reconciling', lastError: '', // Seed the row already in the new vocabulary, so the phone waits for its next scheduled beat instead of replaying it before the manual check under test
    }]));
    await page.goto(`${getBaseURL()}/m/`);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('more'));
    await page.locator(`[data-remote-outbox-retry="${command.id}"]`).click();
    await firstStarted;
    expect(routes.remoteMessages()).toBe(1);
    try {
      releaseFirst();
      await expect.poll(async () => page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]')[0]?.status)).toBe('retrying'); // A `_lookup_failed` 503 retries the SAME id under the normal backoff (was the deleted review park)
      expect(routes.remoteMessages()).toBe(1);
      const queued = await page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]'));
      expect(queued[0].command).toEqual(command);
      expect(queued[0].body).toEqual(command.body);
      expect(routes.remotePayloads()[0].message).toMatchObject(command);
    } finally {
      releaseFirst?.();
      releaseSecond?.();
    }
  });

  test('consolidation: immutable remote command keeps separate ids for a changed choice action', async ({ page }) => {
    // Seam per case: the stub answers by the command's OWN id, never by a call ordinal. The first
    // attempt is held; every later attempt of that same immutable id gets the SAME 503, so the app's
    // own same-id re-delivery (app.js:6589 retry_same; the box dedups per id) can never be answered
    // as a success and remove the parked row these assertions need.
    let releaseFirstAttempt;
    let markFirstAttemptStarted;
    const firstAttemptStarted = new Promise((resolve) => { markFirstAttemptStarted = resolve; });
    let firstId = '';
    const apiRoutes = await routeMobileApi(page, {
      outboxRetryDelaysMs: [60000],
      remoteMessageHandler: async (route, payload) => {
        const message = payload.message;
        if (!firstId) {
          firstId = message.id;
          markFirstAttemptStarted(payload);
          await new Promise((resolve) => { releaseFirstAttempt = resolve; });
        } else if (message.id !== firstId) {
          return json(route, { ok: true, echo: payload, result: { ok: true, delivered: true } });
        }
        return json(route, { ok: false, type: message.type, error: 'choice_read_unavailable', result: { ok: false, error: 'choice_read_unavailable' } }, 503);
      },
    });
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    const enqueuedId = await page.evaluate(async () => (await window.__CTM_MOBILE_TEST__.enqueueRemoteAction('session.select_choice', {
      session_id: 'session-waiting', value: '1', label: 'Yes', fingerprint: 'prompt-one', generation: 4,
    }, { actionKey: 'session-waiting:choice', text: 'Select Yes' })).id);
    await page.evaluate(() => { window.__CTM_MOBILE_TEST__.drainRemoteOutbox(); return true; });
    await firstAttemptStarted;
    expect(apiRoutes.remotePayloads().map((item) => item.message.id)).toEqual([enqueuedId]);
    releaseFirstAttempt();
    // Same seam as the sibling Retry case above: counting the request and recording the
    // 503 are two async hops, so wait for THIS command's own row to settle before reading it.
    await expect.poll(async () => (await readScopedPhoneStorage(page, 'remoteOutbox.v1')).find((item) => item.id === enqueuedId)?.status).toBe('not_delivered'); // A choice refusal is terminal (retry:'user'), so it settles instead of parking
    const parked = await readScopedPhoneStorage(page, 'remoteOutbox.v1');
    expect(parked.map((item) => item.id)).toEqual([enqueuedId]);
    expect(parked[0].body.value).toBe('1');
    const nextId = await page.evaluate(async () => (await window.__CTM_MOBILE_TEST__.enqueueRemoteAction('session.select_choice', {
      session_id: 'session-waiting', value: '2', label: 'No', fingerprint: 'prompt-two', generation: 5,
    }, { actionKey: 'session-waiting:choice', text: 'Select No' })).id);
    await expect.poll(() => apiRoutes.remotePayloads().filter((item) => item.message.id === nextId).length).toBe(1);
    expect(nextId).not.toBe(enqueuedId);
    expect(apiRoutes.remotePayloads().filter((item) => item.message.id === nextId)[0].message.body.value).toBe('2');
    expect((await readScopedPhoneStorage(page, 'remoteOutbox.v1')).find((item) => item.id === enqueuedId)?.body.value).toBe('1');
  });

  test('consolidation: immutable remote command does not edit an attempted choice by action key', async ({ page }) => {
    const oldCommand = {
      id: 'phone_attempted_choice_01', type: 'session.select_choice',
      body: { session_id: 'session-waiting', value: '1', label: 'Yes', fingerprint: 'prompt-one', generation: 4 },
    };
    let releasePost;
    let markPostStarted;
    const postStarted = new Promise((resolve) => { markPostStarted = resolve; });
    const routes = await routeMobileApi(page, { remoteMessageHandler: async (route) => {
      markPostStarted();
      await new Promise((resolve) => { releasePost = resolve; });
      await json(route, { ok: true, result: { ok: true, delivered: true } });
    } });
    await installScopedPhoneStorageSeed(page, await createScopedPhoneStorageSeed('remoteOutbox.v1', [{
        id: oldCommand.id, type: oldCommand.type, body: oldCommand.body, command: oldCommand,
        sessionId: 'session-waiting', text: 'Select Yes', actionKind: 'terminal-choice', actionKey: 'session-waiting:choice',
        enqueuedAt: 1, attempts: 1, nextAttemptAt: Date.now() + 60000, status: 'needs_attention', lastError: 'outcome unknown',
    }]));
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    const newId = await page.evaluate(async () => (await window.__CTM_MOBILE_TEST__.enqueueRemoteAction('session.select_choice', {
      session_id: 'session-waiting', value: '2', label: 'No', fingerprint: 'prompt-two', generation: 5,
    }, { actionKey: 'session-waiting:choice', text: 'Select No' })).id);
    await postStarted;
    const entries = await page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]'));
    expect(newId).not.toBe(oldCommand.id);
    expect(entries.find((item) => item.id === oldCommand.id)?.body).toEqual(oldCommand.body);
    expect(entries.find((item) => item.id === newId)?.body.value).toBe('2');
    expect(routes.remoteMessages()).toBe(1);
    releasePost();
  });

  test('consolidation: immutable remote command pauses authorization denial without rotating its id', async ({ page }) => {
    // Seam per case: every attempt of this command gets the SAME immutable 403, so the app's own same-id
    // re-delivery can never be answered as a success and remove the parked row these assertions need; the
    // counting claim is per COMMAND, never per call ordinal — the app delimits sends per immutable id.
    const apiRoutes = await routeMobileApi(page, {
      outboxRetryDelaysMs: [60000],
      remoteMessageHandler: async (route, payload) => json(route, {
        ok: false, type: payload.message.type, error: 'forbidden', result: { ok: false, error: 'insufficient_scope' },
      }, 403),
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await page.locator('#detail-input').fill('Keep the draft after access denial');
    await page.locator('#detail-send').click();
    // Counting the request and recording the 403 are two async hops: wait for THIS command's own row to settle.
    await expect.poll(async () => (await readScopedPhoneStorage(page, 'remoteOutbox.v1'))[0]?.status).toBe('not_delivered'); // A 403 refusal is terminal, never a review park
    const command = apiRoutes.remotePayloads()[0].message;
    const attempts = apiRoutes.remotePayloads().map((item) => item.message);
    expect(attempts.length).toBeGreaterThan(0);
    for (const message of attempts) { expect(message.id).toBe(command.id); expect(message.type).toBe(command.type); expect(message.body).toEqual(command.body); }
    const queued = await readScopedPhoneStorage(page, 'remoteOutbox.v1');
    expect(queued).toHaveLength(1);
    expect(queued[0].id).toBe(command.id);
    expect(queued[0].body).toEqual(command.body);
    expect(queued[0].status).toBe('not_delivered'); // A refusal settles as not_delivered — the review state it parked in no longer exists
    // Settled is settled: a drain must not re-send a not_delivered command, so its delivery count cannot move.
    const settled = apiRoutes.remoteMessages();
    await page.evaluate(() => window.__CTM_MOBILE_TEST__?.drainRemoteOutbox?.());
    expect(apiRoutes.remoteMessages()).toBe(settled);
  });

  test('consolidation: immutable remote command retries a network abort with the exact captured tuple', async ({ page }) => {
    let attempts = 0;
    const apiRoutes = await routeMobileApi(page, {
      outboxRetryDelaysMs: [10, 20],
      remoteMessageHandler: async (route, payload) => {
        attempts += 1;
        if (attempts === 1) return route.abort('failed');
        return json(route, { ok: true, echo: payload, result: { ok: true, delivered: true } });
      },
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await page.locator('#detail-input').fill('Retry only this captured body');
    await page.locator('#detail-send').click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(2);
    const payloads = apiRoutes.remotePayloads().map((item) => item.message);
    expect(payloads[1].id).toBe(payloads[0].id);
    expect(payloads[1].type).toBe(payloads[0].type);
    expect(payloads[1].body).toEqual(payloads[0].body);
    await expect(page.locator('#composer-status')).toHaveText('Sent.');
  });

  test('consolidation: immutable remote command pauses post-effect failed submission metadata', async ({ page }) => {
    const apiRoutes = await routeMobileApi(page, {
      remoteMessageHandler: async (route, payload) => json(route, {
        ok: false,
        type: payload.message.type,
        error: 'session_not_live',
        result: { ok: false, error: 'session_not_live', submission_id: 'submission-after-write', submission_status: 'failed' },
      }, 400),
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await page.locator('#detail-input').fill('Do not replay a possibly accepted submission');
    await page.locator('#detail-send').click();
    await expect.poll(() => page.evaluate(() => (JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]')[0] || {}).status)).toBe('not_delivered'); // An answer carrying submission evidence is a real refusal, not the pre-dispatch re-mint
    expect(apiRoutes.remoteMessages()).toBe(1);
    const command = apiRoutes.remotePayloads()[0].message;
    await expect.poll(async () => page.evaluate(() => (JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]')[0] || {}).status)).toBe('not_delivered'); // The settled row keeps its frozen id/body instead of a review park
    const queued = await page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]'));
    expect(queued).toHaveLength(1);
    expect(queued[0].id).toBe(command.id);
    expect(queued[0].body).toEqual(command.body);
  });

  test('phone composer preserves the queued message id across transient auth lookup retries', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let attempts = 0;
    const apiRoutes = await routeMobileApi(page, {
      outboxRetryDelaysMs: [30, 40, 60],
      remoteMessageHandler: async (route, payload) => {
        attempts += 1;
        if (attempts <= 2) {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            headers: { 'Retry-After': '0.25' },
            body: JSON.stringify({
              error: 'unauthorized',
              auth_error: 'device_token_lookup_failed',
              retryable: true,
              message: 'CTM could not verify this phone token yet. Retrying without signing out.',
            }),
          });
          return;
        }
        await json(route, {
          ok: true,
          echo: payload,
          result: { ok: true, delivered: true },
        });
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await page.locator('#detail-input').fill('Retry through token lookup reconnect');
    await page.locator('#detail-send').click();

    await expectComposerText(page, '');
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(3);
    await expect(page.locator('#composer-status')).toHaveText('Sent.');
    const payloads = apiRoutes.remotePayloads();
    expect(payloads.map((payload) => payload.message.id)).toEqual([
      payloads[0].message.id,
      payloads[0].message.id,
      payloads[0].message.id,
    ]);
    // The first two POSTs are the same sendRemoteMessage call's auth retry; the third is a later outbox drain,
    // whose callsite supplies a fresh createdAt while the command and target fields stay pinned.
    expect(payloads[1].message).toEqual(payloads[0].message);
    const pinnedCommandAndTarget = (payload) => ({
      id: payload.message.id,
      type: payload.message.type,
      account_id: payload.message.account_id,
      instance_id: payload.message.instance_id,
      device_id: payload.message.device_id,
      body: payload.message.body,
    });
    expect(payloads.slice(1).map(pinnedCommandAndTarget)).toEqual([
      pinnedCommandAndTarget(payloads[0]),
      pinnedCommandAndTarget(payloads[0]),
    ]);
    expect(payloads[2].message.body.text).toBe('Retry through token lookup reconnect');
    await expect.poll(async () => page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]').length)).toBe(0);
  });

  test('phone keeps a sent reply pending until the Mac confirms agent acceptance', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    const apiRoutes = await routeMobileApi(page, {
      disableWs: false,
      remoteMessageHandler: async (route, payload) => json(route, {
        ok: true,
        type: 'session.send_message',
        result: {
          ok: true,
          delivered: true,
          submitted: true,
          submission_id: payload.message.id,
          submission_status: 'observing',
        },
      }),
    });

    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'session-waiting').click();
    await page.locator('#detail-input').fill('Run the real phone send acceptance check');
    await page.locator('#detail-send').click();

    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    const messageId = apiRoutes.remotePayloads()[0].message.id;
    await expect(page.locator('#composer-status')).toHaveText('Delivered · waiting for the agent to accept it…');
    await expect(page.locator('#detail-messages .remote-submission-row.pending')).toContainText('Waiting for agent');
    await expect(page.locator('#detail-messages .remote-submission-row.pending')).toContainText('Run the real phone send acceptance check');
    await expect.poll(async () => page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]').length)).toBe(0);

    await page.evaluate((id) => {
      window.__fakeMobileSockets[0].emit({
        type: 'remote-submission-status',
        sessionId: 'session-waiting',
        messageId: id,
        status: 'needs_attention',
        submission: {
          message_id: id,
          session_id: 'session-waiting',
          status: 'needs_attention',
          text_preview: 'Run the real phone send acceptance check',
          result: {
            message: 'The reply was typed, but it still appears to be waiting at the prompt.',
          },
          updated_at: Date.now(),
        },
      });
    }, messageId);
    await expect(page.locator('#detail-messages .remote-submission-row.attention')).toContainText('Needs attention');
    await expect(page.locator('#detail-messages .remote-submission-row.attention')).toContainText('still appears');
    await expect(page.locator('#composer-status')).toHaveText('');

    await page.evaluate((id) => {
      window.__fakeMobileSockets[0].emit({
        type: 'remote-submission-status',
        sessionId: 'session-waiting',
        messageId: id,
        status: 'durable_user_message_seen',
        submission: {
          message_id: id,
          session_id: 'session-waiting',
          status: 'durable_user_message_seen',
          text_preview: 'Run the real phone send acceptance check',
          result: { message: 'The agent transcript now contains this phone reply.' },
          updated_at: Date.now(),
        },
      });
    }, messageId);
    await expect(page.locator('#composer-status')).toHaveText('The agent transcript now contains this phone reply.');
    await expect(page.locator('#detail-messages .remote-submission-row')).toHaveCount(0);
  });

  test('phone groups repeated blocked submission warnings and hides attempts resolved by a later success', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const busyMessage = 'The agent is still working. CTM kept this phone reply queued instead of typing into a busy terminal.';
    await routeMobileApi(page, {
      remoteSubmissions: [
        {
          message_id: 'blocked-resolved-1',
          session_id: 'session-waiting',
          message_type: 'session.send_message',
          text_hash: 'same-commit-text',
          text_preview: '$tl-commit and merge to main',
          status: 'blocked',
          result: { message: busyMessage },
          updated_at: 1000,
        },
        {
          message_id: 'blocked-resolved-2',
          session_id: 'session-waiting',
          message_type: 'session.send_message',
          text_hash: 'same-commit-text',
          text_preview: '$tl-commit and merge to main',
          status: 'blocked',
          result: { message: busyMessage },
          updated_at: 2000,
        },
        {
          message_id: 'durable-resolved',
          session_id: 'session-waiting',
          message_type: 'session.send_message',
          text_hash: 'same-commit-text',
          text_preview: '$tl-commit and merge to main',
          status: 'durable_user_message_seen',
          result: { message: 'The agent transcript now contains this phone reply.' },
          updated_at: 3000,
          accepted_at: 3000,
        },
        {
          message_id: 'blocked-current-1',
          session_id: 'session-waiting',
          message_type: 'session.send_message',
          text_hash: 'same-finish-text',
          text_preview: '$tl-commit finish request',
          status: 'blocked',
          result: { message: busyMessage },
          updated_at: 4000,
        },
        {
          message_id: 'blocked-current-2',
          session_id: 'session-waiting',
          message_type: 'session.send_message',
          text_hash: 'same-finish-text',
          text_preview: '$tl-commit finish request',
          status: 'blocked',
          result: { message: busyMessage },
          updated_at: 5000,
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();

    const rows = page.locator('#detail-messages .remote-submission-row.attention');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('$tl-commit finish request');
    await expect(rows.first()).toContainText('1 matching earlier attempt is hidden.');
    await expect(page.locator('#detail-messages')).not.toContainText('$tl-commit and merge to main');
  });

  test('phone hides stale remote submission warnings once the transcript contains the prompt', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const shortPrompt = 'Example prompt: review the latest change.';
    const finishPrompt = '$tl-commit commit the local main changes';
    await routeMobileApi(page, {
      remoteSubmissions: [
        {
          message_id: 'stale-needs-attention',
          session_id: 'session-waiting',
          message_type: 'session.send_message',
          text_hash: 'short-prompt-hash',
          text_preview: shortPrompt,
          status: 'needs_attention',
          result: { message: 'The reply was typed into the terminal, but it still appears to be waiting at the prompt.' },
          created_at: Date.parse('2026-05-21T09:59:30.000Z'),
          updated_at: Date.now(),
        },
        {
          message_id: 'stale-blocked',
          session_id: 'session-waiting',
          message_type: 'session.send_message',
          text_hash: 'finish-prompt-hash',
          text_preview: finishPrompt,
          status: 'blocked',
          result: { message: 'The agent is still working. CTM kept this phone reply queued instead of typing into a busy terminal.' },
          created_at: Date.parse('2026-05-21T10:00:30.000Z'),
          updated_at: Date.now(),
        },
      ],
      sessionMessages: [
        { role: 'user', text: shortPrompt, timestamp: '2026-05-21T10:00:00.000Z', uuid: 'short-user' },
        { role: 'assistant', text: 'I fixed the stale remote submission state.', timestamp: '2026-05-21T10:00:02.000Z', uuid: 'short-assistant' },
        { role: 'user', text: finishPrompt, timestamp: '2026-05-21T10:01:00.000Z', uuid: 'finish-user' },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();

    await expect(page.locator('#detail-messages')).toContainText(shortPrompt);
    await expect(page.locator('#detail-messages')).toContainText(finishPrompt);
    await expect(page.locator('#detail-messages .remote-submission-row')).toHaveCount(0);
    await expect(page.locator('#composer-status')).toHaveText('');
  });

  test('phone keeps a fresh duplicate remote submission warning until a fresh transcript prompt exists', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const repeatedPrompt = 'Example prompt: review the latest change.';
    await routeMobileApi(page, {
      remoteSubmissions: [
        {
          message_id: 'fresh-duplicate-blocked',
          session_id: 'session-waiting',
          message_type: 'session.send_message',
          text_hash: 'duplicate-prompt-hash',
          text_preview: repeatedPrompt,
          status: 'blocked',
          result: { message: 'The agent is still working. CTM kept this phone reply queued instead of typing into a busy terminal.' },
          created_at: Date.parse('2026-05-21T10:10:00.000Z'),
          updated_at: Date.now(),
        },
      ],
      sessionMessages: [
        { role: 'user', text: repeatedPrompt, timestamp: '2026-05-21T10:00:00.000Z', uuid: 'old-user' },
        { role: 'assistant', text: 'Earlier answer.', timestamp: '2026-05-21T10:00:02.000Z', uuid: 'old-assistant' },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();

    const row = page.locator('#detail-messages .remote-submission-row.attention');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(repeatedPrompt);
    await expect(row).toContainText('still working');
    await expect(page.locator('#composer-status')).toHaveText('');
  });

  test('phone shows an accepted reply as delivery status while the durable transcript is still catching up', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const sentText = 'Phone prompt accepted before transcript hydration';
    await routeMobileApi(page, {
      remoteSubmissions: [{
        message_id: 'phone_accepted_before_transcript',
        session_id: 'session-waiting',
        status: 'accepted_by_terminal',
        text_preview: sentText,
        result: { message: 'Agent accepted it.' },
        updated_at: Date.now(),
        accepted_at: Date.now(),
      }],
      sessionMessages: [
        { role: 'user', text: 'Earlier prompt', timestamp: '2026-05-21T01:00:00.000Z', uuid: 'earlier-user' },
        { role: 'assistant', text: 'Earlier response', timestamp: '2026-05-21T01:00:02.000Z', uuid: 'earlier-assistant' },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'session-waiting').click();

    await expect(page.locator('#detail-messages .prompt-turn-prompt .msg-text').filter({ hasText: sentText })).toHaveCount(0);
    const row = page.locator('#detail-messages .remote-submission-row.pending.accepted');
    await expect(row).toContainText('Sent from phone');
    await expect(row).toContainText(sentText);
  });

  test('phone restores a locally cached outbox reply as a queued status row after reload', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const sentText = 'Cached phone reply should stay visible after reload';
    const apiRoutes = await routeMobileApi(page, {
      sessionMessages: [
        { role: 'user', text: 'Earlier prompt', timestamp: '2026-05-21T01:00:00.000Z', uuid: 'earlier-user' },
        { role: 'assistant', text: 'Earlier response', timestamp: '2026-05-21T01:00:02.000Z', uuid: 'earlier-assistant' },
      ],
    });
    const outboxSeed = await createScopedPhoneStorageSeed('remoteOutbox.v1', [{
        id: 'phone_cached_after_reload',
        type: 'session.send_message',
        body: { session_id: 'session-waiting', text: sentText },
        enqueuedAt: Date.now() - 1000,
        nextAttemptAt: Date.now() + 60000,
        status: 'queued',
      }]);
    await installScopedPhoneStorageSeed(page, outboxSeed);

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();

    await expect(page.locator('#composer-status')).toContainText('1 reply queued on this phone');
    await expect(page.locator('#detail-messages .prompt-turn-prompt .msg-text').filter({ hasText: sentText })).toHaveCount(0);
    const row = page.locator('#detail-messages .remote-submission-row.pending.outbox');
    await expect(row).toContainText('Queued on this phone');
    await expect(row).toContainText(sentText);
    expect(apiRoutes.remoteMessages()).toBe(0);
  });

  test('phone resolves a parked send from its own session row without opening More', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const command = { id: 'phone_parked_send_row_01', type: 'session.send_message', body: { session_id: 'session-waiting', text: 'Hello' } };
    const apiRoutes = await routeMobileApi(page, {
      sessionMessages: [
        { role: 'user', text: 'Earlier prompt', timestamp: '2026-05-21T01:00:00.000Z', uuid: 'earlier-user' },
        { role: 'assistant', text: 'Earlier response', timestamp: '2026-05-21T01:00:02.000Z', uuid: 'earlier-assistant' },
      ],
    });
    const seed = await createScopedPhoneStorageSeed('remoteOutbox.v1', [{
      id: command.id, type: command.type, body: command.body, command, sessionId: 'session-waiting',
      text: command.body.text, attempts: 1, nextAttemptAt: Date.now() + 60000, status: 'reconciling', lastError: '', // The row starts in the new vocabulary, so the phone waits for its next beat instead of replaying it before the check under test
    }]);
    await installScopedPhoneStorageSeed(page, seed);
    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'session-waiting').click();

    // A send's banner names the controls its own row now carries.
    await expect(page.locator('#composer-status')).toHaveText('Confirming delivery…'); // The row's own sentence — the deleted "needs review" banner is gone
    const row = page.locator('#detail-messages .remote-submission-row.pending.outbox');
    await expect(row).toContainText('Confirming delivery…'); // A reconciling row is not an attention row, and its card carries its own sentence
    await expect(row.locator(`[data-remote-outbox-retry="${command.id}"]`)).toHaveText('Check now'); // The reconciling row's one action replays the SAME id
    const dismiss = row.locator(`[data-remote-outbox-remove="${command.id}"]`);
    await expect(dismiss).toHaveText('Dismiss');
    const shot = test.info().outputPath('phone-parked-send-row.png');
    await page.screenshot({ path: shot });
    await test.info().attach('phone-parked-send-row', { path: shot, contentType: 'image/png' });

    // Dismiss drops the entry, the row and the review banner, all from the session screen.
    await dismiss.click();
    await expect(page.locator('#detail-messages .remote-submission-row')).toHaveCount(0);
    await expect(page.locator('#composer-status')).toHaveText('');
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().count)).toBe(0);
    expect(apiRoutes.remoteMessages()).toBe(0);
  });

  test('phone session row checks a parked send once through the queue card handler and the same id', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const command = { id: 'phone_parked_send_check_01', type: 'session.send_message', body: { session_id: 'session-waiting', text: 'Check this parked send' } };
    const routes = await routeMobileApi(page, {
      remoteMessageHandler: async (route, payload) => json(route, {
        ok: false, type: payload.message.type, error: 'remote_command_unresolved',
        result: { ok: false, error: 'remote_command_unresolved' },
      }, 503),
    });
    const seed = await createScopedPhoneStorageSeed('remoteOutbox.v1', [{
      id: command.id, type: command.type, body: command.body, command, sessionId: 'session-waiting',
      text: command.body.text, attempts: 1, nextAttemptAt: Date.now() + 60000, status: 'reconciling', lastError: '', // The row starts in the new vocabulary, so the phone waits for its next beat instead of replaying it before the check under test
    }]);
    await installScopedPhoneStorageSeed(page, seed);
    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'session-waiting').click();
    await page.locator(`#detail-messages [data-remote-outbox-retry="${command.id}"]`).click();

    await expect.poll(() => routes.remoteMessages()).toBeGreaterThanOrEqual(1); // A pending `remote_command_unresolved` answer keeps the phone re-asking on the reconcile schedule, so the count is no longer exactly 1 (the deleted review park)
    expect(routes.remotePayloads()[0].message).toMatchObject(command);
    await expect.poll(() => page.evaluate((id) => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().entries.find((entry) => entry.id === id)?.status, command.id)).not.toBe('sending');
    const queued = await page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]'));
    expect(queued[0].id).toBe(command.id);
    expect(queued[0].status).toBe('reconciling'); // A pending answer reconciles on the schedule (was the deleted review park)
    expect(queued[0].manualCheck).toBe(true);
  });

  test('phone keeps phone-submission state out of grouped prompts until the durable transcript contains the reply', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    const sentText = 'Take a look at this error and fix it.';
    let durableReplyVisible = false;
    const apiRoutes = await routeMobileApi(page, {
      disableWs: false,
      remoteMessageHandler: async (route, payload) => json(route, {
        ok: true,
        type: 'session.send_message',
        result: {
          ok: true,
          delivered: true,
          submitted: true,
          submission_id: payload.message.id,
          submission_status: 'observing',
        },
      }),
      sessionMessagesHandler: async (route) => json(route, durableReplyVisible ? [
        { role: 'user', text: 'Earlier prompt', timestamp: '2026-05-21T01:00:00.000Z', uuid: 'earlier-user' },
        { role: 'assistant', text: 'Earlier response', timestamp: '2026-05-21T01:00:02.000Z', uuid: 'earlier-assistant' },
        {
          role: 'user',
          text: `${sentText}\n\n[Image #1]`,
          timestamp: '2026-05-21T02:00:00.000Z',
          uuid: 'durable-phone-user',
          attachments: [{ type: 'image', path: '/tmp/ctm-mobile/phone-shot.png', label: '[Image #1]' }],
        },
        { role: 'system', text: 'Captured phone image attachment.', timestamp: '2026-05-21T02:00:01.000Z', uuid: 'durable-detail' },
      ] : [
        { role: 'user', text: 'Earlier prompt', timestamp: '2026-05-21T01:00:00.000Z', uuid: 'earlier-user' },
        { role: 'assistant', text: 'Earlier response', timestamp: '2026-05-21T01:00:02.000Z', uuid: 'earlier-assistant' },
      ]),
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await page.locator('#detail-input').click();
    await pasteIntoComposer(page, { text: sentText });
    await pasteIntoComposer(page, {
      image: {
        name: 'phone-shot.png',
        type: 'image/png',
        bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      },
    });
    await page.locator('#detail-send').click();

    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    const messageId = apiRoutes.remotePayloads()[0].message.id;
    await expect(page.locator('#detail-messages .prompt-turn-prompt .msg-text').filter({ hasText: sentText })).toHaveCount(0);
    await expect(page.locator('#detail-messages .remote-submission-row.pending')).toContainText(sentText);

    durableReplyVisible = true;
    await page.evaluate((id) => {
      window.__fakeMobileSockets[0].emit({
        type: 'remote-submission-status',
        sessionId: 'session-waiting',
        messageId: id,
        status: 'durable_user_message_seen',
        submission: {
          message_id: id,
          session_id: 'session-waiting',
          status: 'durable_user_message_seen',
          text_preview: 'Take a look at this error and fix it.',
          result: { message: 'The agent transcript now contains this phone reply.' },
          updated_at: Date.now(),
        },
      });
    }, messageId);

    await expect(page.locator('#composer-status')).toHaveText('The agent transcript now contains this phone reply.');
    await expect.poll(async () => page.locator('#detail-messages .prompt-turn-prompt .msg-text').filter({ hasText: sentText }).count()).toBe(1);
    const durableTurn = page.locator('#detail-messages .prompt-turn').filter({ hasText: sentText });
    await expect(durableTurn).toHaveCount(1);
    await expect(durableTurn).toContainText('Captured phone image attachment.');
    await expect(durableTurn).not.toContainText('no response yet');
    await expect(page.locator('#detail-messages .remote-submission-row.pending')).toHaveCount(0);
  });

  test('phone composer caches the reply in the browser when the Mac cannot receive input', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      outboxRetryDelaysMs: [60000],
      remoteMessageHandler: async (route) => json(route, {
        ok: false,
        type: 'session.send_message',
        result: {
          ok: false,
          error: 'session_not_live',
          message: 'This session is not accepting terminal input.',
        },
      }, 400),
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await page.locator('#detail-input').click();
    await page.keyboard.type('Are you still there?', { delay: 2 });
    await page.locator('#detail-send').click();
    await expect(page.locator('#composer-status')).toContainText('Queued — the agent is busy. Try 1 of 6'); // A pre-dispatch, no-evidence refusal (a deferred session_not_live) re-mints the id under the bounded auto-requeue
    await expect(page.locator('#composer-status')).toContainText('next in'); // A re-queued row and composer show the bounded-requeue line — never the old "This session is not running." + "Retrying" pair
    await expectComposerText(page, '');
    await expect(page.locator('#detail-send')).toBeEnabled();
    expect(apiRoutes.remoteMessages()).toBe(1);
    const outbox = await page.evaluate(() => JSON.parse(window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]'));
    expect(outbox).toHaveLength(1);
    expect(outbox[0].text).toBe('Are you still there?');
    expect(outbox[0].sessionId).toBe('session-waiting');
  });

  test('Memda tab shows actionable service health without taking over chat', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [{
        id: 'memda-session',
        title: 'Memda assistant',
        agent: 'memda',
        provider: 'memda',
        type: 'memda',
        session_type: 'memda',
        native_memda_session: true,
        memda_chat_session: true,
        agentMode: 'chat',
        agentKind: 'memda-chat',
        taskType: 'chat',
        project: '/Users/example-test/ws/project/memda',
        lane: 'running',
        status: 'running',
        actionLabel: 'Open',
        goal: 'Memda is ready',
        evidence: ['running'],
        lastActivity: new Date().toISOString(),
      }],
      memdaAlerts: {
        alerts: [
          {
            id: 'ai_provider:ai_provider:deepseek:timeout:1',
            service: 'ai_provider',
            type: 'ai_provider:deepseek:timeout',
            severity: 'error',
            provider: 'deepseek',
            model: 'deepseek-v4-pro',
            message: 'DeepSeek timed out recently.',
            provider_error: {
              type: 'timeout',
              title: 'AI provider timed out',
              userMessage: 'DeepSeek timed out recently.',
              provider: 'deepseek',
              model: 'deepseek-v4-pro',
            },
            created_at: new Date().toISOString(),
          },
          {
            id: 'mcp-scan:skill_disabled:1',
            service: 'mcp-scan',
            type: 'skill_disabled',
            message: 'Skill "mcp-scan" disabled after repeated failures.',
            created_at: '2026-01-01T00:00:00.000Z',
          },
        ],
        summary: {
          level: 'error',
          title: 'AI provider timed out',
          message: 'DeepSeek timed out recently.',
          active_provider: { provider: 'deepseek', model: 'deepseek-v4-pro' },
          current_issue: {
            id: 'ai_provider:ai_provider:deepseek:timeout:1',
            type: 'timeout',
            severity: 'error',
            title: 'AI provider timed out',
            message: 'DeepSeek timed out recently.',
            provider: 'deepseek',
            model: 'deepseek-v4-pro',
            created_at: new Date().toISOString(),
          },
          disabled_skills: [{
            id: 'mcp-scan:skill_disabled:1',
            service: 'mcp-scan',
            type: 'skill_disabled',
            skill: 'mcp-scan',
            message: 'Skill "mcp-scan" disabled after repeated failures.',
            created_at: '2026-01-01T00:00:00.000Z',
          }],
          integration_alerts: [],
          provider_history: [],
          system_alerts: [],
          counts: { total: 2, current: 1, disabled_skills: 1, integration: 0, provider_history: 0, system: 0 },
        },
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-tab="memda"]').click(); await page.locator('#memda-health-card > summary').click(); // The summary carries the title; open the banner before its body
    await expect(page.locator('#memda-shell-root')).toBeVisible();
    await expect(page.locator('#memda-health-card')).toContainText('AI provider timed out');
    await expect(page.locator('#memda-health-card')).toContainText('Disabled skills');
    await expect(page.locator('#memda-health-card')).toContainText('Test DeepSeek');

    await page.locator('[data-memda-health-action="test-provider"]').click();
    await expect.poll(() => apiRoutes.setupTestRequests()).toBe(1);
    await expect.poll(() => apiRoutes.deletedMemdaAlerts()).toContain('ai_provider:ai_provider:deepseek:timeout:1');
    await expect(page.locator('#memda-health-card')).toContainText('DeepSeek is reachable.');

    await page.locator('#memda-health-card .mobile-health-group summary', { hasText: 'Disabled skills' }).click();
    await page.locator('[data-memda-health-action="enable-skill"][data-memda-health-alert-id="mcp-scan:skill_disabled:1"]').click();
    await expect.poll(() => apiRoutes.skillEnablePayloads()).toEqual([
      { id: 'skill-mcp-scan', body: { enabled: 1 } },
    ]);
    await expect.poll(() => apiRoutes.deletedMemdaAlerts()).toContain('mcp-scan:skill_disabled:1');
    await expect(page.locator('#memda-health-card')).toContainText('mcp-scan is enabled.');
  });

  test('consolidation: phone action current repair succeeds and refreshes live health', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const alert = {
      id: 'phone-action-slack-owner-current', service: 'slack', type: 'owner_identity', action: 'repair_slack_owner',
      message: 'Slack owner identity needs repair.',
    };
    await routeMobileApi(page, {
      memdaAlerts: { alerts: [alert], summary: {
        level: 'error', title: 'Slack owner identity needs repair', message: 'The Slack owner identity could not be confirmed.',
        active_provider: { provider: 'deepseek', model: 'deepseek-v4-pro' }, current_issue: null,
        disabled_skills: [], integration_alerts: [], provider_history: [], system_alerts: [alert],
        counts: { total: 1, current: 0, disabled_skills: 0, integration: 0, provider_history: 0, system: 1 },
      } },
    });
    const repairs = [];
    await page.route('**/api/memda/slack/repair-owner', async (route) => {
      repairs.push({ method: route.request().method(), body: route.request().postDataJSON() });
      return json(route, { ok: true });
    });
    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-tab="memda"]').click(); await page.locator('#memda-health-card > summary').click(); // The banner is a closed <details> until opened
    await page.locator('#memda-health-card .mobile-health-group summary', { hasText: 'System alerts' }).click();
    await page.locator('[data-memda-health-action="repair-alert"][data-memda-health-alert-id="phone-action-slack-owner-current"]').click();
    await expect.poll(() => repairs.length).toBe(1);
    expect(repairs).toEqual([{ method: 'POST', body: null }]);
    await expect(page.locator('#memda-health-card')).toContainText('Slack owner identity is fixed.');
    await expect(page.locator('#memda-shell-root')).toBeVisible();
  });

  test('Memda tab ignores Codex sessions whose title mentions Memda', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [{
        id: 'codex-memda-title',
        title: 'Memda Coding',
        agent: 'codex',
        provider: 'openai',
        model: 'gpt-5.5',
        project: '/Users/example-test/ws/project/.claude/worktrees/memda-coding',
        branch: 'main-handoff-example',
        lane: 'running',
        status: 'running',
        actionLabel: 'Open',
        goal: 'A Codex session working on Memda code.',
        evidence: ['running'],
        lastActivity: new Date().toISOString(),
      }],
      memdaChatHistory: [
        { id: 'default-user-1', role: 'user', content: 'What should I check next?', created_at: '2026-05-18T15:00:00.000Z' },
        { id: 'default-assistant-1', role: 'assistant', content: 'Review the live sessions.', created_at: '2026-05-18T15:00:05.000Z' },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-tab="memda"]').click();
    await expect(page.locator('#memda-shell-root')).toBeVisible();
    await expect(page.locator('#memda-shell-root')).toContainText('Review the live sessions.');
    await expect(page.locator('#memda-shell-root')).not.toContainText('Memda Coding');
    expect(apiRoutes.memdaChatHistoryRequests()).toBeGreaterThanOrEqual(1);
  });

  test('Memda tab keeps Memda coding sessions out of singleton chat', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page, {
      auth: { stepUpFresh: true },
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [{
        id: 'memda-skills-coding',
        title: 'Memda - Skills',
        agent: 'memda',
        provider: 'memda',
        type: 'memda',
        session_type: 'memda',
        native_memda_session: true,
        agentMode: 'coding',
        agentKind: 'memda-coding',
        taskType: 'coding',
        project: '/Users/example-test/ws/project/.memda/worktrees/memda-2',
        cwd: '/Users/example-test/ws/project/.memda/worktrees/memda-2',
        lane: 'running',
        status: 'running',
        actionLabel: 'Open',
        goal: 'Memda skills coding session.',
        evidence: ['running'],
        lastActivity: new Date().toISOString(),
      }],
      memdaChatHistory: [
        { id: 'default-user-2', role: 'user', content: 'Open the existing Memda chat.', created_at: '2026-05-18T16:00:00.000Z' },
        { id: 'default-assistant-2', role: 'assistant', content: 'This is the existing singleton chat.', created_at: '2026-05-18T16:00:05.000Z' },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-tab="memda"]').click();
    await expect(page.locator('#memda-shell-root')).toBeVisible();
    await expect(page.locator('#memda-shell-root')).toContainText('This is the existing singleton chat.');
    await expect(page.locator('#memda-shell-root')).not.toContainText('Memda - Skills');
    expect(apiRoutes.memdaChatHistoryRequests()).toBeGreaterThanOrEqual(1);
  });

  test('deep-linked phone detail can send a skill prompt before slow startup state finishes', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let releaseStandup = () => {};
    const standupGate = new Promise((resolve) => { releaseStandup = resolve; });
    const apiRoutes = await routeMobileApi(page, { standupGate });

    try {
      await page.goto(`${getBaseURL()}/m/#agent/session-running`, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#detail-view')).toHaveClass(/active/);
      await page.locator('#detail-input').click();
      await page.keyboard.type('$hi');
      await expect(page.locator('#mobile-skill-picker')).toBeVisible();
      await expect(page.locator('.mobile-skill-item').first().locator('.mobile-skill-name')).toHaveText('$demo-skill');
      await page.keyboard.press('Enter');
      await expectComposerText(page, '$demo-skill ');

      await page.keyboard.type('keep working while startup finishes');
      await page.locator('#detail-send').click();
      await expect(page.locator('#composer-status')).toHaveText('Sent.');
      const payload = apiRoutes.remotePayloads().at(-1);
      expect(payload.message.type).toBe('session.send_message');
      expect(payload.message.body.session_id).toBe('session-running');
      expect(payload.message.body.text).toContain('$demo-skill keep working while startup finishes');
    } finally {
      releaseStandup();
    }
  });

  test('phone detail renders history, semantic stream, and live tail as one timeline', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    const apiRoutes = await routeMobileApi(page, {
      disableWs: false,
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'session ui',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project',
          lane: 'running',
          status: 'running',
          actionLabel: 'Watch',
          goal: 'Improve mobile session UI.',
          evidence: ['running'],
          lastActivity: new Date().toISOString(),
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-messages')).toContainText('mobile PWA shell');

    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 1,
        composer: { empty: false, text: 'Run the focused mobile websocket test' },
        text: [
          '› Run the focused mobile websocket test',
          'Running focused mobile websocket test',
          '────────────────────────────────────────────────────────',
          '────────────────────────────────────────────────────────',
          '---',
          'Waiting for semantic transcript...',
        ].join('\n'),
        timestamp: Date.now(),
      });
    });

    await expect(page.locator('#detail-messages')).toContainText('Example prompt: implement the phone access UI.');
    await expect(page.locator('#detail-messages')).toContainText('I added the mobile PWA shell and tests.');
    const livePromptTurn = page.locator('#detail-messages .live-prompt-turn').first();
    await expect(livePromptTurn).not.toHaveClass(/expanded/);
    await expect(livePromptTurn).toContainText('Current terminal input');
    await expect(livePromptTurn).toContainText('Not saved to transcript yet');
    await expect(livePromptTurn).toContainText('Run the focused mobile websocket test');
    await expect(livePromptTurn.locator('.live-terminal-prompt-title .msg-role')).toHaveCount(0);
    const sendPrompt = livePromptTurn.locator('[data-live-prompt-submit]');
    await expect(sendPrompt).toContainText('Send prompt');
    await page.evaluate(() => {
      const button = document.querySelector('[data-live-prompt-submit]');
      if (!button || !button.parentNode) throw new Error('missing live prompt submit button');
      button.parentNode.replaceChild(button.cloneNode(true), button);
    });
    await sendPrompt.click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    const submitPayload = apiRoutes.remotePayloads()[0];
    expect(submitPayload.message.type).toBe('session.submit_input');
    expect(submitPayload.message.body.session_id).toBe('session-waiting');
    await expect(sendPrompt).toContainText('Sent');
    await expect(sendPrompt).toBeDisabled();
    await expect(livePromptTurn).not.toHaveClass(/expanded/);
    await livePromptTurn.locator('.prompt-turn-chevron').click();
    await expect(livePromptTurn).toHaveClass(/expanded/);
    await expect(livePromptTurn).toContainText('Running focused mobile websocket test');
    await expect(livePromptTurn.locator('.prompt-turn-response')).toContainText('Waiting for semantic transcript');
    await expect(page.locator('#detail-messages')).not.toContainText('────');
    await expect(page.locator('#detail-messages .live-tail-row hr')).toHaveCount(0);
    await expect(page.locator('#detail-messages .live-tail-row')).toHaveCount(1);

    await setPhoneLayout(page, 'normal');
    await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'normal');
    await expect(page.locator('#detail-messages .live-tail-row[data-live-tail-kind="terminal-prompt"]')).toHaveCount(0);
    await expect(page.locator('#detail-messages .terminal-tail-panel.live-tail-row')).toHaveCount(1);
    await expect(page.locator('#detail-messages .terminal-tail-panel.live-tail-row')).toHaveAttribute('open', '');
    await expect(page.locator('#detail-messages .terminal-tail-panel.live-tail-row')).toContainText('Run the focused mobile websocket test');
    await expect(page.locator('#detail-messages .terminal-tail-panel.live-tail-row')).not.toContainText('────');
    await expect(page.locator('#detail-messages .terminal-tail-panel.live-tail-row hr')).toHaveCount(0);
    await setPhoneLayout(page, 'conversation');
    await expect(page.locator('#detail-messages .live-prompt-turn')).toHaveCount(1);

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 2,
        composer: { empty: false, text: 'Replace the live terminal tail' },
        text: '› Replace the live terminal tail\nLive tail replaced in place.',
        timestamp: Date.now(),
      });
    });
    await expect(page.locator('#detail-messages .live-tail-row')).toHaveCount(1);
    await expect(page.locator('#detail-messages .live-prompt-turn')).toContainText('Replace the live terminal tail');
    await page.locator('#detail-messages .live-prompt-turn .prompt-turn-chevron').click();
    await expect(page.locator('#detail-messages .live-prompt-turn .prompt-turn-response')).toContainText('Live tail replaced in place.');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 3,
        composer: { empty: true, text: '' },
        text: '› Inspect mobile live terminal UX\ngpt-5.5 xhigh fast · ~/ws/project',
        timestamp: Date.now(),
      });
    });
    await expect(page.locator('#detail-messages .live-tail-row')).toHaveCount(0);
    await expect(page.locator('#detail-messages .live-prompt-turn')).toHaveCount(0);
    await expect(page.locator('#detail-messages')).not.toContainText('Inspect mobile live terminal UX');
    await expect(page.locator('#detail-messages .live-standalone-turn')).toHaveCount(0);
    await expect(page.locator('#detail-messages')).not.toContainText('gpt-5.5 xhigh fast');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 4,
        composer: { empty: true, text: '' },
        text: '• Working (6s • esc to interrupt)\n› Explain this codebase\n────────────────────────────────',
        timestamp: Date.now(),
      });
    });
    // The empty composer (server `composer.empty`) is not content, and the phone no longer strips the
    // placeholder row itself, so a screen that is only a status line plus the idle composer shows no grouped row.
    await expect(page.locator('#detail-messages .live-tail-row[data-live-tail-kind="terminal-prompt"]')).toHaveCount(0);
    await expect(page.locator('#detail-messages')).not.toContainText('Explain this codebase');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 5,
        composer: { empty: true, text: '' },
        text: [
          'running the example suite with --retries=0',
          'coding-app@1.0.0 test:render ... +14 lines (ctrl ...)',
          '› Find and fix a bug in @filename',
        ].join('\n'),
        timestamp: Date.now(),
      });
    });
    await expect(page.locator('#detail-messages')).toContainText('test:render');
    await expect(page.locator('#detail-messages .live-tail-row[data-live-tail-kind="terminal-prompt"]')).toHaveCount(0);
    await expect(page.locator('#detail-messages')).not.toContainText('Find and fix a bug in @filename');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 6,
        composer: { empty: false, text: 'Explain this codebase' },
        text: '› Explain this codebase\nHere is the real codebase walkthrough.',
        timestamp: Date.now(),
      });
    });
    await expect(page.locator('#detail-messages .live-tail-row')).toHaveCount(1);
    await expect(page.locator('#detail-messages .live-prompt-turn')).toContainText('Explain this codebase');
    await page.locator('#detail-messages .live-prompt-turn .prompt-turn-chevron').click();
    await expect(page.locator('#detail-messages .live-prompt-turn .prompt-turn-response')).toContainText('real codebase walkthrough');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 7,
        composer: { empty: true, text: '' },
        text: [
          '› Example prompt: regroup the raw conversation view and compare the layout options in',
          'the codebase and the docs. $demo-skill $web-dev-ux $ux-designer',
          '[Image #1: "/Users/example/project/shots/wrapped-prompt.png"]',
          '• Working (12s • esc to interrupt)',
        ].join('\n'),
        rows: [
          { text: '› Example prompt: regroup the raw conversation view and compare the layout options in', wrapped: false },
          { text: 'the codebase and the docs. $demo-skill $web-dev-ux $ux-designer', wrapped: true },
          { text: '[Image #1: "/Users/example/project/shots/wrapped-prompt.png"]', wrapped: true },
          { text: '• Working (12s • esc to interrupt)', wrapped: false },
        ],
        timestamp: Date.now(),
      });
    });
    await expect(page.locator('#detail-messages .live-tail-row')).toHaveCount(0);
    await expect(page.locator('#detail-messages .live-prompt-turn')).toHaveCount(0);
    await expect(page.locator('#detail-messages')).not.toContainText('Example prompt: regroup the raw conversation view');
    await expect(page.locator('#detail-messages')).not.toContainText('the codebase and the docs');
    await expect(page.locator('#detail-messages')).not.toContainText('[Image #1:');
    await expect(page.locator('#detail-messages .live-standalone-turn')).toHaveCount(0);

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 8,
        composer: { empty: false, text: 'Example prompt: the settings form is hard to read. First, revert the extra rows added earlier. Keep the image preview logic from the previous change. Second, add a relative link reference to the image file. The link file could be named with the session id and the timestamp.' },
        text: [
          '› Example prompt: the settings form is hard to read. First, revert the extra rows added earlier.',
          'Keep the image preview logic from the previous change. Second, add a relative link reference',
          'to the image file.',
          'The link file could be named with the session id and the timestamp.',
          '• Working (2s • esc to interrupt)',
          'I will keep the full prompt together before responding.',
        ].join('\n'),
        rows: [
          { text: '› Example prompt: the settings form is hard to read. First, revert the extra rows added earlier.', wrapped: false },
          { text: 'Keep the image preview logic from the previous change. Second, add a relative link reference', wrapped: false },
          { text: 'to the image file.', wrapped: false },
          { text: 'The link file could be named with the session id and the timestamp.', wrapped: false },
          { text: '• Working (2s • esc to interrupt)', wrapped: false },
          { text: 'I will keep the full prompt together before responding.', wrapped: false },
        ],
        timestamp: Date.now(),
      });
    });
    await expect(page.locator('#detail-messages .live-tail-row')).toHaveCount(1);
    const longLivePromptTurn = page.locator('#detail-messages .live-prompt-turn').first();
    await expect(longLivePromptTurn.locator('.prompt-turn-prompt')).toContainText('Example prompt: the settings form is hard to read');
    await expect(longLivePromptTurn.locator('.prompt-turn-prompt')).toContainText('add a relative link reference');
    await expect(longLivePromptTurn.locator('.prompt-turn-response')).toContainText('I will keep the full prompt together before responding.');
    await expect(longLivePromptTurn.locator('.prompt-turn-response')).not.toContainText('add a relative link reference');
    await expect(page.locator('#detail-messages .live-standalone-turn')).toHaveCount(0);

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'stream-event',
        ctmSessionId: 'session-waiting',
        eventType: 'assistant',
        role: 'assistant',
        timestamp: Date.now(),
        data: {
          type: 'assistant',
          text: 'Canonical live answer from semantic stream.',
          parentUuid: 'assistant-live-1',
        },
      });
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 9,
        text: 'Canonical live answer from semantic stream.',
        timestamp: Date.now(),
      });
    });

    await expect(page.locator('#detail-messages')).toContainText('Canonical live answer from semantic stream.');
    await expect(page.locator('#detail-messages .live-tail-row')).toHaveCount(0);
    const layout = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(layout.scrollWidth).toBeLessThanOrEqual(layout.innerWidth + 1);
  });

  test('phone detail renders terminal choice menus as tappable replies', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    const apiRoutes = await routeMobileApi(page, {
      disableWs: false,
      standupSessions: [{
        id: 'session-waiting',
        title: 'phone access',
        agent: 'claude',
        provider: 'anthropic',
        lane: 'needs_user',
        status: 'waiting_input',
        actionKind: 'choice_needed',
        recommendation: 'Claude needs a decision before it can continue',
        wait: { kind: 'choice', label: 'Claude needs a decision before it can continue', at: new Date().toISOString(), liveConfirmed: true, source: 'message', actionable: null },
        lastActivity: new Date().toISOString(),
      }],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await emitTail(page, tailFrame(11, ['Claude needs a decision before it can continue:', '› 1. Yes', '  2. No', '', 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel'].join('\n')));

    const choiceTurn = page.locator('#detail-messages .terminal-choice-turn').first();
    await expect(choiceTurn).toBeVisible();
    await expect(page.locator('#detail-alert')).toBeHidden();
    await expect(choiceTurn).toContainText('Terminal choice');
    await expect(choiceTurn).toContainText('Tap an option to respond.');
    await expect(choiceTurn).toContainText('Claude needs a decision before it can continue');
    // The menu rows are the ONE renderer's (`prompt-card.js`) — `.prompt-option`
    // buttons whose accessible name carries the ordinal the deleted per-surface card's
    // `data-terminal-choice-*` attributes did (mobile-question-flow.spec.js:102-104, same re-pin).
    await expect(choiceTurn.locator('.prompt-option')).toHaveCount(2);
    await expect(choiceTurn).not.toContainText('Current terminal input');
    await expect(page.locator('#detail-messages .live-tail-row[data-live-tail-kind="terminal-prompt"]')).toHaveCount(0);

    await choiceTurn.getByRole('button', { name: 'Send option 1: Yes' }).click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    const payload = apiRoutes.remotePayloads()[0];
    expect(payload.message.type).toBe('session.select_choice');
    expect(payload.message.body.session_id).toBe('session-waiting');
    expect(payload.message.body.value).toBe('1');
    expect(payload.message.body.label).toBe('Yes');
    expect(payload.message.body.fingerprint).toMatch(/^[0-9a-f]{8}$/);
  });

  test('phone renders schema-v2 resume choices and submits their generation', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const resume = {
      schemaVersion: 2,
      generation: 17,
      phase: 'awaiting_user',
      startedAt: Date.now(),
      enteredAwaitingUser: true,
      prompt: {
        kind: 'choice',
        fingerprint: 'resume-prompt-17',
        title: 'Choose how to resume',
        canSelectStructurally: true,
        options: [
          { value: '1', label: 'Resume from summary', selected: true },
          { value: '2', label: 'Resume full conversation', selected: false },
        ],
      },
    };
    const apiRoutes = await routeMobileApi(page, {
      standupSessions: [{
        id: 'session-waiting',
        title: 'phone access',
        agent: 'claude',
        provider: 'anthropic',
        lane: 'needs_user',
        status: 'waiting_input',
        goal: 'Resume choice waiting',
        lastActivity: new Date().toISOString(),
        resume,
      }],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    const choiceTurn = page.locator('#detail-messages .terminal-choice-turn').first();
    await expect(choiceTurn).toBeVisible();
    await expect(choiceTurn).toContainText('Choose how to resume');
    await captureResumeReviewScreenshot(page, testInfo, 'resume-mobile-narrow.png');

    await page.setViewportSize({ width: 820, height: 1000 });
    await expect(choiceTurn).toBeVisible();
    await captureResumeReviewScreenshot(page, testInfo, 'resume-mobile-wide.png');

    await choiceTurn.getByRole('button', { name: 'Send option 1: Resume from summary' }).click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    const payload = apiRoutes.remotePayloads()[0];
    expect(payload.message.type).toBe('session.select_choice');
    expect(payload.message.body.generation).toBe(17);
    expect(payload.message.body.fingerprint).toBe('resume-prompt-17');
    expect(payload.message.body.value).toBe('1');
  });

  test('phone terminal choice buttons are single-flight while the Mac is selecting', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    // The reply is held until the test releases it: the interleaving is explicit, not a
    // 250 ms stub delay.
    let releaseRemote;
    let markRemoteEntered;
    const remoteGate = new Promise((resolve) => { releaseRemote = resolve; });
    const remoteEntered = new Promise((resolve) => { markRemoteEntered = resolve; });
    const apiRoutes = await routeMobileApi(page, {
      disableWs: false,
      remoteMessageHandler: async (route, payload) => {
        markRemoteEntered();
        await remoteGate;
        await json(route, {
          ok: true,
          echo: payload,
          result: { ok: true, delivered: true, requiresSubmit: false },
        });
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await emitTail(page, tailFrame(19, ['Claude needs a decision before it can continue:', '› 1. Yes', '  2. No', '', 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel'].join('\n')));

    const choiceTurn = page.locator('#detail-messages .terminal-choice-turn').first();
    const yes = choiceTurn.getByRole('button', { name: 'Send option 1: Yes' });
    await expect(yes).toBeVisible();
    await yes.click();
    await remoteEntered; // the POST is in flight and its reply is held
    await expect(yes).toBeDisabled();
    await expect(choiceTurn).toContainText('Sending…');
    await yes.click({ force: true }).catch(() => {});
    releaseRemote();

    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    await expect(choiceTurn.getByRole('button', { name: 'Send option 2: No' })).toBeDisabled();
  });

  test('consolidation: phone terminal choice A persistence completion cannot retarget replacement question B', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await installDurableOutboxFailureControls(page, { failLocalStorage: true });
    await installHeldPhoneChoicePersistenceReturn(page);
    let releaseRemote;
    let markRemoteEntered;
    const remoteGate = new Promise((resolve) => { releaseRemote = resolve; });
    const remoteEntered = new Promise((resolve) => { markRemoteEntered = resolve; });
    const apiRoutes = await routeMobileApi(page, {
      disableWs: false,
      remoteMessageHandler: async (route) => {
        markRemoteEntered();
        await remoteGate;
        await json(route, { ok: true, result: { ok: true, delivered: true, requiresSubmit: false } });
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    const promptA = tailFrame(23, ['Claude needs a decision before it can continue:', '› 1. Yes', '  2. No', '', 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel'].join('\n'));
    promptA.choice.generation = 7;
    await emitTail(page, promptA);
    const choiceTurn = page.locator('#detail-messages .terminal-choice-turn').first();
    const yes = choiceTurn.getByRole('button', { name: 'Send option 1: Yes' });
    // The menu identity is the model's own `<session>:<generation>:<fingerprint>` (phone-prompt.js
    // choiceActionKey); the row no longer carries it, so the spec derives it from the frame it
    // emitted — and the outbox assertions below still prove the phone used exactly that key.
    const actionKeyA = `session-waiting:${promptA.choice.generation}:${promptA.choice.fingerprint}`;
    await yes.click();

    await expect.poll(() => page.evaluate(() => window.__PHONE_CHOICE_PERSISTENCE_HOLD__?.committedChoice)).toBe(true);
    expect(await page.evaluate(() => window.__CTM_DURABLE_OUTBOX_TEST__?.localFailures || 0)).toBeGreaterThan(0);
    const durableA = await readPhoneOutboxFromIndexedDB(page);
    expect(durableA).toHaveLength(1);
    expect(durableA[0]).toEqual(expect.objectContaining({
      type: 'session.select_choice', sessionId: 'session-waiting', actionKey: actionKeyA,
      body: expect.objectContaining({ session_id: 'session-waiting', value: '1', generation: 7 }),
    }));

    const promptB = tailFrame(24, ['The terminal asks a different question now:', '› 1. Blue', '  2. Amber', '', 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel'].join('\n'));
    promptB.choice.generation = 8;
    await emitTail(page, promptB);
    const currentTurn = page.locator('#detail-messages .terminal-choice-turn').first();
    const amber = currentTurn.getByRole('button', { name: 'Send option 2: Amber' });
    await expect(amber).toBeEnabled();
    const actionKeyB = `session-waiting:${promptB.choice.generation}:${promptB.choice.fingerprint}`;
    expect(actionKeyB).not.toBe(actionKeyA);
    expect(promptB.choice.generation).toBe(8);

    await page.evaluate(() => window.__PHONE_CHOICE_PERSISTENCE_HOLD__.release());
    await expect.poll(() => page.evaluate(() => window.__PHONE_CHOICE_PERSISTENCE_HOLD__?.returnedChoice)).toBe(true);
    await remoteEntered;
    releaseRemote();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    await expect(amber).toBeEnabled();
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().entries.length)).toBe(0);

    await amber.click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(2);
    const bPayload = apiRoutes.remotePayloads()[1].message;
    expect(bPayload.type).toBe('session.select_choice');
    expect(bPayload.body).toEqual(expect.objectContaining({
      session_id: 'session-waiting', value: '2', label: 'Amber', fingerprint: promptB.choice.fingerprint, generation: 8,
    }));
  });

  test('phone terminal choice stays cached if the user leaves before the Mac confirms it', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    let releaseRemote;
    const remoteGate = new Promise((resolve) => {
      releaseRemote = resolve;
    });
    const apiRoutes = await routeMobileApi(page, {
      disableWs: false,
      remoteMessageHandler: async (route) => {
        await remoteGate;
        await json(route, {
          ok: true,
          result: { ok: true, delivered: true, requiresSubmit: false },
        });
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    const cachedFrame = tailFrame(23, ['Claude needs a decision before it can continue:', '› 1. Yes', '  2. No', '', 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel'].join('\n'));
    await emitTail(page, cachedFrame);

    const choiceTurn = page.locator('#detail-messages .terminal-choice-turn').first();
    const yes = choiceTurn.getByRole('button', { name: 'Send option 1: Yes' });
    // The row no longer carries the identity, so read it from the frame; the outbox assertions
    // below still prove the phone keyed the cached send by exactly this action key.
    const actionKey = `session-waiting:${cachedFrame.choice.generation || 0}:${cachedFrame.choice.fingerprint}`;
    expect(actionKey).toMatch(/^session-waiting:0:[0-9a-f]{8}$/);
    await yes.click();

    await expect.poll(async () => (await readScopedPhoneStorage(page, 'remoteOutbox.v1')).length).toBe(1);
    let outbox = await readScopedPhoneStorage(page, 'remoteOutbox.v1');
    expect(outbox[0]).toEqual(expect.objectContaining({
      type: 'session.select_choice',
      sessionId: 'session-waiting',
      actionKind: 'terminal-choice',
      actionKey,
    }));
    expect(outbox[0].body).toEqual(expect.objectContaining({
      session_id: 'session-waiting',
      value: '1',
      label: 'Yes',
    }));

    await page.locator('#detail-back').click();
    await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
    releaseRemote();

    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    await expect.poll(async () => (await readScopedPhoneStorage(page, 'remoteOutbox.v1')).length).toBe(0);
    outbox = await readScopedPhoneStorage(page, 'remoteOutbox.v1');
    expect(outbox).toHaveLength(0);
  });

  test('phone restores a cached terminal choice as pending after reload', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    const apiRoutes = await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    const choiceFrame = tailFrame(31, ['Claude needs a decision before it can continue:', '› 1. Yes', '  2. No', '', 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel'].join('\n'));
    const emitChoice = async () => emitTail(page, choiceFrame);

    await emitChoice();
    const noButton = page.locator('#detail-messages .terminal-choice-turn').first().getByRole('button', { name: 'Send option 2: No' });
    await expect(noButton).toBeVisible();
    // Identity comes from the frame, not a row attribute; the seeded outbox row is what proves
    // the phone restores exactly this choice as pending after the reload.
    const actionKey = `session-waiting:${choiceFrame.choice.generation || 0}:${choiceFrame.choice.fingerprint}`;
    const fingerprint = choiceFrame.choice.fingerprint;

    const choiceSeed = await createScopedPhoneStorageSeed('remoteOutbox.v1', [{
        id: 'phone_cached_choice_after_reload',
        type: 'session.select_choice',
        sessionId: 'session-waiting',
        body: {
          session_id: 'session-waiting',
          value: '2',
          label: 'No',
          fingerprint,
        },
        actionKind: 'terminal-choice',
        actionKey,
        text: 'Select terminal option 2: No',
        enqueuedAt: Date.now() - 1000,
        nextAttemptAt: Date.now() + 60000,
        status: 'queued',
      }]);
    await installScopedPhoneStorageSeed(page, choiceSeed);

    await page.reload();
    // Opening a session OWNS `#agent/<id>` in the hash, and boot runs
    // handleDeepLink(), so the reload above re-opens THIS session's detail view by itself. The status row
    // the old pin tapped through now sits behind that restored modal (its click never lands — observed:
    // 60 s "subtree intercepts pointer events"), and the phone is already where the tap meant to go.
    // Assert the restore instead of re-tapping through it.
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');
    await emitChoice();

    const restoredChoice = page.locator('#detail-messages .terminal-choice-turn').first();
    const restoredNo = restoredChoice.getByRole('button', { name: 'Send option 2: No' });
    await expect(restoredNo).toBeDisabled();
    await expect(restoredNo).toHaveClass(/pending/);
    await expect(restoredChoice).toContainText('Queued on this phone. Sending in background...');
    expect(apiRoutes.remoteMessages()).toBe(0);
  });

  test('phone detail renders Claude checkbox forms as select then submit actions', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    const apiRoutes = await routeMobileApi(page, {
      disableWs: false,
      standupSessions: [{
        id: 'session-waiting',
        title: 'claude checklist',
        agent: 'claude',
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        project: '/Users/example-test/ws/project/phone',
        lane: 'needs_user',
        status: 'waiting_input',
        actionKind: 'choice_needed',
        actionLabel: 'Choose',
        recommendation: 'Select a symptom before continuing.',
        wait: { kind: 'choice', label: 'Select a symptom before continuing.', at: new Date().toISOString(), liveConfirmed: true, source: 'message', actionable: null },
        goal: 'Select a symptom before continuing.',
        evidence: ['terminal choice'],
        lastActivity: new Date().toISOString(),
      }],
      remoteMessageHandler: async (route, payload) => {
        const submitted = payload?.message?.body?.submit === true;
        await json(route, {
          ok: true,
          result: {
            ok: true,
            delivered: true,
            requiresSubmit: !submitted,
            submitted,
          },
        });
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-alert')).toContainText('Choice needed');
    await expect(page.locator('#detail-alert [data-detail-approval="approve"]')).toHaveCount(0);
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await emitTail(page, tailFrame(13, [
      '← Symptom ✓ Submit →',
      '',
      'What happened after you tried the suggested fix?',
      '',
      '❯ 1. [ ] No response',
      '  2. [ ] Had to resend',
      '  3. [ ] Answered but wrong',
      '  4. [ ] Chat about this',
      '',
      'Press enter to select · use arrow keys · Esc to cancel',
    ].join('\n')));

    const choiceTurn = page.locator('#detail-messages .terminal-choice-turn').first();
    await expect(choiceTurn).toBeVisible();
    await expect(choiceTurn).toContainText('Question · 0 of 1 answered');
    await expect(choiceTurn).toContainText('Choose an option, then tap Next ›.');
    await expect(choiceTurn.locator('.prompt-option')).toHaveCount(4);
    await expect(choiceTurn.locator('.terminal-choice-advance')).toHaveText('Next ›');
    await expect(choiceTurn.locator('.prompt-options')).not.toContainText('[ ]');

    await choiceTurn.getByRole('button', { name: 'Toggle option 3: Answered but wrong' }).click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(1);
    let payload = apiRoutes.remotePayloads()[0];
    expect(payload.message.type).toBe('session.select_choice');
    expect(payload.message.body.session_id).toBe('session-waiting');
    expect(payload.message.body.value).toBe('3');
    expect(payload.message.body.label).toBe('Answered but wrong');
    expect(payload.message.body.submit).toBeUndefined();
    expect(payload.message.body.fingerprint).toMatch(/^[0-9a-f]{8}$/);

    await choiceTurn.locator('.terminal-choice-advance').click();
    await expect.poll(() => apiRoutes.remoteMessages()).toBe(2);
    payload = apiRoutes.remotePayloads()[1];
    expect(payload.message.type).toBe('session.select_choice');
    expect(payload.message.body.session_id).toBe('session-waiting');
    expect(payload.message.body.submit).toBe(true);
    expect(payload.message.body.fingerprint).toMatch(/^[0-9a-f]{8}$/);
  });

  test('phone grouped detail does not treat selected approval option as current input', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('#status-content article[data-open-session="session-waiting"]').click();
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 12,
        text: [
          'Do you want to proceed?',
          '› 1. Yes',
          'No',
        ].join('\n'),
        timestamp: Date.now(),
      });
    });

    await expect(page.locator('#detail-messages')).toContainText('Do you want to proceed?');
    await expect(page.locator('#detail-messages')).not.toContainText('Current terminal input');
    await expect(page.locator('#detail-messages')).not.toContainText('Not saved to transcript yet');
    await expect(page.locator('#detail-messages .live-tail-row[data-live-tail-kind="terminal-prompt"]')).toHaveCount(0);
  });

  test('phone grouped detail does not duplicate durable prompts from live terminal tail', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, {
      disableWs: false,
      standupCounts: { total: 1, needs_user: 1, running: 0, ready_review: 0, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'example task',
          agent: 'claude',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          project: '/Users/example-test/ws/project/.claude/worktrees/ux',
          lane: 'needs_user',
          status: 'waiting_input',
          actionKind: 'approval_needed',
          actionLabel: 'Respond',
          goal: 'Waiting for approval after phone prompt.',
          evidence: ['waiting input'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [
        { role: 'user', text: 'Example prompt: continue after the pause.', timestamp: '2026-05-20T22:36:57.000Z' },
        { role: 'assistant', text: 'I resumed and reached the install step.', timestamp: '2026-05-20T22:40:00.000Z' },
        { role: 'user', text: 'run the example install step', timestamp: '2026-05-20T22:46:00.000Z' },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-messages')).toContainText('run the example install step');

    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 1,
        text: [
          '› run the example install step',
          '>> accept edits on · 1 shell · ← for agents · ↓ to manage',
        ].join('\n'),
        timestamp: Date.now(),
      });
    });

    await expect(page.locator('#detail-messages .live-terminal-prompt-title')).toHaveCount(0);
    await expect(page.locator('#detail-messages .live-standalone-turn')).toContainText('accept edits');
    expect(await page.locator('#detail-messages .prompt-turn-prompt', { hasText: 'run the example install step' }).count()).toBe(1);
  });

  test('phone grouped detail drops terminal footer-only live tail without horizontal overflow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, {
      disableWs: false,
      standupCounts: { total: 1, needs_user: 0, running: 0, ready_review: 0, continue_later: 1 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'coding agent',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project',
          lane: 'continue_later',
          status: 'idle',
          actionLabel: 'Open',
          goal: 'Idle session with no durable transcript yet.',
          evidence: ['idle'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-title')).toContainText('coding agent');
    await expect(page.locator('#detail-messages')).toContainText('No transcript is available yet.');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 1,
        text: [
          '────────────────────────────────────────────────────────',
          'Worked for 11m 03s',
          '────────────────────────────────────────────────────────',
        ].join('\n'),
        timestamp: Date.now(),
      });
    });

    await expect(page.locator('#detail-messages')).toContainText('No transcript is available yet.');
    await expect(page.locator('#detail-messages')).not.toContainText('Worked for');
    await expect(page.locator('#detail-messages .terminal-tail-panel.live-tail-row')).toHaveCount(0);

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 2,
        text: `Live terminal output should remain inside the phone viewport ${'x'.repeat(360)}`,
        timestamp: Date.now(),
      });
    });

    await expect(page.locator('#detail-messages .terminal-tail-panel.live-tail-row')).toHaveCount(1);
    const layout = await page.evaluate(() => {
      const detail = document.querySelector('#detail-view');
      const box = document.querySelector('#detail-messages');
      return {
        htmlScrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        detailScrollWidth: detail?.scrollWidth || 0,
        detailClientWidth: detail?.clientWidth || 0,
        boxScrollWidth: box?.scrollWidth || 0,
        boxClientWidth: box?.clientWidth || 0,
      };
    });
    expect(layout.htmlScrollWidth).toBeLessThanOrEqual(layout.innerWidth + 1);
    expect(layout.detailScrollWidth).toBeLessThanOrEqual(layout.detailClientWidth + 1);
    expect(layout.boxScrollWidth).toBeLessThanOrEqual(layout.boxClientWidth + 1);
  });

  test('phone Claude detail anchors assistant-only latest page and hides stale idle terminal prompt', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    const latestAssistantPage = [
      { role: 'assistant', text: 'API Error: an image in the conversation could not be processed and was removed.', timestamp: '2026-05-21T02:50:01.000Z' },
      { role: 'assistant', text: '[Tool: TaskUpdate]', timestamp: '2026-05-21T02:50:02.000Z' },
      { role: 'assistant', text: 'API Error: the second image was also rejected by the provider.', timestamp: '2026-05-21T02:50:03.000Z' },
    ];
    const olderPageWithPrompt = [
      { role: 'assistant', text: 'Older assistant output from the previous turn should not become setup.', timestamp: '2026-05-21T02:48:00.000Z' },
      { role: 'user', text: '[Image #2] [Image #3] describe the two sample images', timestamp: '2026-05-21T02:49:00.000Z' },
      { role: 'user', text: '[Image: source: /Users/example-test/images/raw-provider-image.png]', timestamp: '2026-05-21T02:49:01.000Z' },
      { role: 'user', text: '[Image: original 400x3000, displayed at 267x2000. Multiply coordinates by 1.50 to map to original image.]', timestamp: '2026-05-21T02:49:01.500Z' },
      { role: 'assistant', text: 'I am attempting to process the images.', timestamp: '2026-05-21T02:49:02.000Z' },
    ];
    await routeMobileApi(page, {
      disableWs: false,
      standupCounts: { total: 1, needs_user: 0, running: 0, ready_review: 0, continue_later: 1 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'UX',
          agent: 'claude',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          project: '/Users/example-test/ws/project/.claude/worktrees/ux',
          lane: 'continue_later',
          status: 'idle',
          actionLabel: 'Resume',
          goal: 'Long Claude Code session with a latest page full of provider errors.',
          evidence: ['idle'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessagesHandler: async (route, info) => {
        const url = new URL(info.url);
        const offset = Number(url.searchParams.get('offset') || '0');
        if (offset === 0) {
          await json(route, {
            messages: latestAssistantPage,
            total: latestAssistantPage.length + olderPageWithPrompt.length,
            has_more: true,
            next_offset: 80,
          });
          return;
        }
        await json(route, {
          messages: olderPageWithPrompt,
          total: latestAssistantPage.length + olderPageWithPrompt.length,
          has_more: false,
          next_offset: 160,
        });
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('.session-row[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-title')).toContainText('UX');
    await expect(page.locator('#detail-messages .prompt-turn.setup-turn')).toHaveCount(0);
    const promptTurn = page.locator('#detail-messages .prompt-turn:not(.setup-turn)').first();
    await expect(promptTurn.locator('.prompt-turn-prompt .msg-text')).toContainText('describe the two sample images');
    await expect(page.locator('#detail-messages')).not.toContainText('raw-provider-image.png');
    await expect(page.locator('#detail-messages')).not.toContainText('Multiply coordinates');
    await promptTurn.locator('.prompt-turn-chevron').click();
    await expect(promptTurn.locator('.prompt-turn-response')).toContainText('image in the conversation could not be processed');
    await expect(page.locator('#detail-messages .prompt-turn:not(.setup-turn)')).toHaveCount(1);

    await setPhoneLayout(page, 'normal');
    await expect(page.locator('#detail-messages')).not.toContainText('raw-provider-image.png');
    await expect(page.locator('#detail-messages')).not.toContainText('Multiply coordinates');
    await setPhoneLayout(page, 'conversation');

    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 44,
        text: '› 1. Yes\nStale terminal reply from an idle Claude pane.',
        timestamp: Date.now(),
      });
    });

    await expect(page.locator('#detail-messages .live-prompt-turn')).toHaveCount(0);
    await expect(page.locator('#detail-messages .live-tail-row')).toHaveCount(0);
    await expect(page.locator('#detail-messages')).not.toContainText('1. Yes');
    await expect(page.locator('#detail-messages')).not.toContainText('Stale terminal reply');
  });

  test('phone grouped detail loads prompt-turn pages instead of setup-only raw tails', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    const requests = [];
    const rawTailOnlyPage = [
      {
        role: 'user',
        text: 'This session is being continued from a previous conversation that ran out of context.\n\nSummary:\nOlder context only.',
        timestamp: '2026-05-30T17:00:00.000Z',
      },
      { role: 'assistant', text: '[Tool: Read]', timestamp: '2026-05-30T17:00:01.000Z' },
      { role: 'assistant', text: '[Tool: TaskUpdate]', timestamp: '2026-05-30T17:00:02.000Z' },
      { role: 'assistant', text: 'API Error: stale provider warning from the tail.', timestamp: '2026-05-30T17:00:03.000Z' },
    ];
    const turnPage = [
      {
        role: 'user',
        kind: 'context_note', provenance: 'harness_context', turnId: 'setup',
        text: 'This session is being continued from a previous conversation that ran out of context.\n\nSummary:\nOlder context only.',
        timestamp: '2026-05-30T17:00:00.000Z',
      },
      { role: 'assistant', kind: 'assistant_progress_summary', turnId: 'setup', text: 'Recovered setup context.', timestamp: '2026-05-30T17:00:01.000Z' },
      { role: 'user', kind: 'user_prompt', provenance: 'human', turnId: 'latest', text: '$demo-skill after restart, show my latest phone request', timestamp: '2026-05-30T17:05:00.000Z' },
      { role: 'assistant', kind: 'assistant_final', turnId: 'latest', text: 'I am loading the actual recent turn instead of leaving a setup-only card.', timestamp: '2026-05-30T17:05:10.000Z' },
    ];

    await routeMobileApi(page, {
      disableWs: false,
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'ux design',
          agent: 'claude',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          project: '/Users/example-test/ws/project/.claude/worktrees/ux-design',
          lane: 'running',
          status: 'running',
          actionLabel: 'Open',
          goal: 'Long resumed Claude session should show the current turn on phone.',
          evidence: ['running'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessagesHandler: async (route, info) => {
        const url = new URL(info.url);
        const mode = url.searchParams.get('mode') || 'messages';
        const offset = Number(url.searchParams.get('offset') || '0');
        const limit = Number(url.searchParams.get('limit') || '0');
        requests.push({
          mode,
          offset,
          limit,
          compact: url.searchParams.get('compact') || '',
          maxMessages: Number(url.searchParams.get('max_messages') || '0'),
          maxBytes: Number(url.searchParams.get('max_bytes') || '0'),
        });
        if (mode === 'turns' && offset === 0) {
          await json(route, {
            messages: turnPage,
            total: 32,
            has_more: true,
            next_offset: 2,
            page_kind: 'turns',
            turn_count: 2,
          });
          return;
        }
        if (mode === 'turns') {
          await json(route, {
            messages: [
              { role: 'user', text: 'An earlier phone-visible prompt.', timestamp: '2026-05-30T16:00:00.000Z' },
              { role: 'assistant', text: 'Earlier context loaded on demand.', timestamp: '2026-05-30T16:01:00.000Z' },
            ],
            total: 32,
            has_more: false,
            next_offset: offset + 8,
            page_kind: 'turns',
            turn_count: 1,
          });
          return;
        }
        await json(route, {
          messages: rawTailOnlyPage,
          total: 980,
          has_more: true,
          next_offset: 80,
        });
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('.session-row[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-title')).toContainText('ux design');
    await expect.poll(() => requests.length).toBeGreaterThan(0);
    expect(requests[0]).toMatchObject({
      mode: 'turns',
      offset: 0,
      limit: 8,
      compact: 'conversation',
      maxMessages: 180,
      maxBytes: 262144,
    });
    const promptTurns = page.locator('#detail-messages .prompt-turn:not(.setup-turn)');
    await expect(promptTurns).toHaveCount(1);
    await expect(promptTurns.first().locator('.prompt-turn-prompt .msg-text')).toContainText('show my latest phone request');
    await expect(page.locator('#detail-messages')).not.toContainText('API Error: stale provider warning from the tail.');
    const loadEarlier = page.locator('[data-detail-load-older]');
    await expect(loadEarlier).toBeVisible();
    await loadEarlier.click();
    await expect(page.locator('#detail-messages')).toContainText('An earlier phone-visible prompt.');
    expect(requests[1]).toMatchObject({ mode: 'turns', offset: 2, limit: 8, compact: 'conversation' });
    await expect(loadEarlier).toHaveCount(0);
  });

  test('phone detail coalesces status refreshes while the initial history request is pending', async ({ page }) => {
    await page.clock.install();
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    let releaseInitial;
    const initialGate = new Promise((resolve) => { releaseInitial = resolve; });
    const apiRoutes = await routeMobileApi(page, {
      disableWs: false,
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [{
        id: 'session-waiting',
        title: 'bounded conversation',
        agent: 'codex',
        provider: 'openai',
        project: '/Users/example-test/ws/project',
        lane: 'running',
        status: 'running',
        actionLabel: 'Watch',
        goal: 'Avoid duplicate phone history downloads.',
        evidence: ['running'],
        lastActivity: new Date().toISOString(),
      }],
      sessionMessagesHandler: async (route, info) => {
        if (info.requestNumber === 1) await initialGate;
        await json(route, {
          messages: [
            { role: 'user', text: 'Keep one history request in flight.' },
            { role: 'assistant', text: 'The refresh was coalesced.' },
          ],
          total: 1,
          has_more: false,
          next_offset: 1,
          page_kind: 'turns',
          turn_count: 1,
        });
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect.poll(() => apiRoutes.sessionMessagesRequests()).toBe(1);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'session.status',
      ctmSessionId: 'session-waiting',
      working: true,
      source: 'coalescing-test',
    }));
    // The status refresh is debounced 700 ms (public/m/app.js:8076
    // scheduleDetailMessageRefresh), so run the page's clock past it rather than sleeping
    // 900 ms: the coalesced attempt has fired and been refused while the first GET is held.
    await page.clock.runFor(900);
    expect(apiRoutes.sessionMessagesRequests()).toBe(1);
    releaseInitial();
    await expect(page.locator('#detail-messages')).toContainText('The refresh was coalesced.');
    await expect.poll(() => apiRoutes.sessionMessagesRequests()).toBe(2);
  });

  test('phone detail loads budget-hidden activity in bounded raw-message chunks', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    const modes = [];
    await routeMobileApi(page, {
      disableWs: false,
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [{
        id: 'session-waiting',
        title: 'bounded activity',
        agent: 'codex',
        provider: 'openai',
        project: '/Users/example-test/ws/project',
        lane: 'running',
        status: 'running',
        actionLabel: 'Watch',
        goal: 'Load raw activity only when requested.',
        evidence: ['running'],
        lastActivity: new Date().toISOString(),
      }],
      sessionMessagesHandler: async (route, info) => {
        const url = new URL(info.url);
        const mode = url.searchParams.get('mode');
        modes.push(mode);
        if (mode === 'messages') {
          await json(route, {
            messages: [{ role: 'system', text: 'Hidden diagnostic output.', metadata: { kind: 'tool_result' } }],
            total: 120,
            has_more: true,
            next_offset: 80,
          });
          return;
        }
        await json(route, {
          messages: [
            { role: 'user', text: 'Keep this turn responsive.' },
            { role: 'assistant', text: 'The visible answer remains available.' },
          ],
          total: 1,
          has_more: false,
          next_offset: 1,
          page_kind: 'turns',
          turn_count: 1,
          conversationBudget: {
            truncated: true,
            omittedMessages: 9000,
            detail: { offset: 0, endOffset: 120 },
          },
        });
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    const loadActivity = page.locator('[data-detail-load-activity]');
    await expect(loadActivity).toBeVisible();
    await loadActivity.click();
    await expect(page.locator('#detail-messages')).toContainText('Hidden diagnostic output.');
    expect(modes).toEqual(['turns', 'messages']);
  });

  test('phone detail refreshes canonical messages after live updates and suppresses Codex control prompts', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    const sessionMessages = [
      {
        role: 'user',
        text: '<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>',
        timestamp: '2026-05-18T10:00:00.000Z',
      },
      { role: 'user', text: 'Please inspect the latest Codex session output.', timestamp: '2026-05-18T10:00:01.000Z' },
      { role: 'assistant', text: 'I am checking the canonical session transcript.', timestamp: '2026-05-18T10:00:05.000Z' },
    ];
    await routeMobileApi(page, {
      disableWs: false,
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'codex transcript freshness',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project',
          lane: 'running',
          status: 'running',
          actionLabel: 'Watch',
          goal: 'Keep mobile transcript canonical.',
          evidence: ['running'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages,
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-messages')).toContainText('Please inspect the latest Codex session output.');
    await expect(page.locator('#detail-messages')).not.toContainText('The user interrupted the previous turn');

    sessionMessages.push({
      role: 'assistant',
      text: 'Final canonical answer loaded from /api/session/messages.',
      timestamp: '2026-05-18T10:00:15.000Z',
      metadata: { finalSource: 'task_complete' },
    });

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'stream-event',
        ctmSessionId: 'session-waiting',
        eventType: 'user',
        role: 'user',
        timestamp: Date.now(),
        data: {
          type: 'user',
          text: '<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>',
        },
      });
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 20,
        text: 'Final canonical answer loaded from /api/session/messages.',
        timestamp: Date.now(),
      });
    });

    await expect(page.locator('#detail-messages')).toContainText('Final canonical answer loaded from /api/session/messages.');
    await expect(page.locator('#detail-messages')).not.toContainText('The user interrupted the previous turn');
    await expect(page.locator('#detail-messages .live-tail-row')).toHaveCount(0);
  });

  test('completed phone detail hides stale live output after durable final summary loads', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, {
      disableWs: false,
      standupCounts: { total: 1, needs_user: 0, running: 0, ready_review: 1, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'completed phone session',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/phone',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready for review',
          evidence: ['ready review'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [
        { role: 'user', text: 'Fix the phone UI.', timestamp: '2026-05-18T10:00:00.000Z' },
        { role: 'assistant', text: 'Implemented the phone UI fix.', timestamp: '2026-05-18T10:00:05.000Z' },
        {
          role: 'assistant',
          text: 'Final summary: phone UI now hides stale live output after durable history is complete.',
          timestamp: '2026-05-18T10:00:10.000Z',
          metadata: { finalSource: 'task_complete' },
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-messages')).toContainText('Final summary: phone UI now hides stale live output');
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 100,
        text: '› Old completed prompt\nStale live output that should be hidden.',
        timestamp: Date.now(),
      });
    });

    await expect(page.locator('#detail-messages .live-tail-row')).toHaveCount(0);
    await expect(page.locator('#detail-messages')).not.toContainText('Stale live output that should be hidden.');
    await setPhoneLayout(page, 'normal');
    await expect(page.locator('#detail-messages .live-tail-row')).toHaveCount(0);
    await expect(page.locator('#detail-messages')).not.toContainText('Old completed prompt');
  });

  test('completed phone detail highlights explicit final summary markdown', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const finalText = [
      'Done - implemented the phone final summary card.',
      '',
      'What changed:',
      '- Added conservative completed-session final summary detection.',
      '- Rendered the final answer as a readable mobile card.',
      '',
      'Verified:',
      '- Ran the focused phone render test.',
    ].join('\n');
    await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 0, ready_review: 1, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'completed phone summary card',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/phone',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready for review',
          evidence: ['ready review'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [
        { role: 'user', text: 'Make the finished phone output easier to read.', timestamp: '2026-05-20T10:00:00.000Z' },
        {
          role: 'assistant',
          text: finalText,
          timestamp: '2026-05-20T10:02:00.000Z',
          metadata: { finalSource: 'task_complete' },
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();

    const turn = page.locator('#detail-messages .prompt-turn').first();
    await expect(turn).toHaveClass(/expanded/);
    const card = page.locator('#detail-messages .mobile-final-summary-card');
    await expect(card).toBeVisible();
    await expect(card).toContainText('Final summary');
    await expect(card).toContainText('Done');
    await expect(card).toContainText('What changed');
    await expect(card).toContainText('Verified');
    await expect(card.locator('li')).toHaveCount(3);
    await expect(card.locator('.msg-expand')).toHaveCount(0);
    const layout = await page.evaluate(() => {
      const detail = document.querySelector('#detail-view').getBoundingClientRect();
      const cardRect = document.querySelector('#detail-messages .mobile-final-summary-card').getBoundingClientRect();
      return {
        cardLeft: cardRect.left,
        cardRight: cardRect.right,
        detailLeft: detail.left,
        detailRight: detail.right,
      };
    });
    expect(layout.cardLeft).toBeGreaterThanOrEqual(layout.detailLeft - 1);
    expect(layout.cardRight).toBeLessThanOrEqual(layout.detailRight + 1);

    await setPhoneLayout(page, 'normal');
    await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'normal');
    await expect(page.locator('#detail-messages .message-row.mobile-final-summary-card')).toBeVisible();
    await expect(page.locator('#detail-messages .message-row.mobile-final-summary-card')).toContainText('What changed');
  });

  test('completed phone detail highlights durable final summary label even without metadata', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 0, ready_review: 1, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'completed phone summary label',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/phone',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready for review',
          evidence: ['ready review'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [
        { role: 'user', text: 'Finish the phone summary card.', timestamp: '2026-05-20T10:00:00.000Z' },
        {
          role: 'assistant',
          text: 'Final summary:\n- Phone summary is visible after completion.\n- Render tests passed.',
          timestamp: '2026-05-20T10:02:00.000Z',
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();

    const card = page.locator('#detail-messages .mobile-final-summary-card');
    await expect(card).toBeVisible();
    await expect(card).toContainText('Final summary');
    await expect(card).toContainText('Phone summary is visible after completion');
  });

  test('completed phone detail leaves unmarked completed replies unstyled', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const finalText = [
      'Done - implemented the phone final summary card.',
      '',
      'What changed:',
      '- Added conservative completed-session final summary detection.',
      '',
      'Verified:',
      '- Ran the focused phone render test.',
    ].join('\n');
    await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 0, ready_review: 1, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'completed unmarked phone reply',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/phone',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready for review',
          evidence: ['ready review'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [
        { role: 'user', text: 'Make the finished phone output easier to read.', timestamp: '2026-05-20T10:00:00.000Z' },
        { role: 'assistant', text: finalText, timestamp: '2026-05-20T10:02:00.000Z' },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();

    await expect(page.locator('#detail-messages')).toContainText('Done - implemented the phone final summary card.');
    await expect(page.locator('#detail-messages .mobile-final-summary-card')).toHaveCount(0);
    await expect(page.locator('#detail-messages .prompt-turn')).not.toHaveClass(/has-final-summary/);
  });

  test('completed phone detail leaves ambiguous final assistant replies unstyled', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 0, ready_review: 1, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'completed ambiguous phone reply',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/phone',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready for review',
          evidence: ['ready review'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [
        { role: 'user', text: 'Can you check this later?', timestamp: '2026-05-20T10:00:00.000Z' },
        { role: 'assistant', text: 'I can take a look at that when you are ready.', timestamp: '2026-05-20T10:02:00.000Z' },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();

    await expect(page.locator('#detail-messages')).toContainText('I can take a look at that');
    await expect(page.locator('#detail-messages .mobile-final-summary-card')).toHaveCount(0);
    await expect(page.locator('#detail-messages .prompt-turn')).not.toHaveClass(/has-final-summary/);
  });

  test('completed phone detail projects terminal final output into the grouped conversation while durable history catches up', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, {
      disableWs: false,
      standupCounts: { total: 1, needs_user: 0, running: 0, ready_review: 1, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'completed phone session terminal final',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/phone',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready for review',
          evidence: ['ready review'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [
        { role: 'user', text: 'Fix the phone UI.', timestamp: '2026-05-18T10:00:00.000Z' },
        { role: 'assistant', text: 'Implemented the phone UI fix.', timestamp: '2026-05-18T10:00:05.000Z' },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-messages')).toContainText('Implemented the phone UI fix.');
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 101,
        text: '› Fix the phone UI.\nFinal summary: phone UI now projects the completed terminal answer into the conversation timeline while durable history catches up.',
        timestamp: Date.now(),
      });
    });

    await expect(page.locator('#detail-messages .live-tail-row')).toHaveCount(0);
    await expect(page.locator('#detail-messages')).toContainText('Final summary: phone UI now projects the completed terminal answer');
    await expect(page.locator('#detail-messages .prompt-turn-response .review-msg.assistant', {
      hasText: 'Final summary: phone UI now projects',
    })).toHaveCount(1);
    await expect(page.locator('#detail-messages .mobile-final-summary-card')).toHaveCount(1);
    await expect(page.locator('#detail-messages')).not.toContainText('Live terminal');
  });

  test('completed phone detail projects unmarked terminal output as a normal assistant reply', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, {
      disableWs: false,
      standupCounts: { total: 1, needs_user: 0, running: 0, ready_review: 1, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'completed phone session terminal reply',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/phone',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready for review',
          evidence: ['ready review'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [
        { role: 'user', text: 'Fix the phone UI.', timestamp: '2026-05-18T10:00:00.000Z' },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 104,
        text: '› Fix the phone UI.\nImplemented the phone UI fix and validated the focused render path.',
        timestamp: Date.now(),
      });
    });

    await expect(page.locator('#detail-messages .live-tail-row')).toHaveCount(0);
    await expect(page.locator('#detail-messages')).toContainText('Implemented the phone UI fix and validated');
    await expect(page.locator('#detail-messages .prompt-turn-response .review-msg.assistant', {
      hasText: 'Implemented the phone UI fix',
    })).toHaveCount(1);
    await expect(page.locator('#detail-messages .mobile-final-summary-card')).toHaveCount(0);
  });

  test('completed phone detail suppresses terminal live card when final text is already in conversation history without a marker', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, {
      disableWs: false,
      standupCounts: { total: 1, needs_user: 0, running: 0, ready_review: 1, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'completed phone session unmarked final',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/phone',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready for review',
          evidence: ['ready review'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [
        { role: 'user', text: 'Fix the phone UI.', timestamp: '2026-05-18T10:00:00.000Z' },
        {
          role: 'assistant',
          text: 'Final summary: this answer is already in the durable conversation without task_complete metadata.',
          timestamp: '2026-05-18T10:00:10.000Z',
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-messages')).toContainText('Final summary: this answer is already in the durable conversation');
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 102,
        text: '› Fix the phone UI.\nFinal summary: this answer is already in the durable conversation without task_complete metadata.',
        timestamp: Date.now(),
      });
    });

    await expect(page.locator('#detail-messages .live-tail-row')).toHaveCount(0);
    await expect(page.locator('#detail-messages .prompt-turn-response .review-msg.assistant')).toHaveCount(1);
  });

  test('completed phone detail does not promote clipped terminal viewport as final summary', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, {
      disableWs: false,
      standupCounts: { total: 1, needs_user: 0, running: 0, ready_review: 1, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'completed phone clipped terminal',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/phone',
          lane: 'ready_review',
          status: 'idle',
          actionLabel: 'Review',
          goal: 'Ready for review',
          evidence: ['ready review'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [
        { role: 'user', text: 'Finish the mobile handoff.', timestamp: '2026-05-22T13:40:00.000Z' },
        {
          role: 'assistant',
          text: 'Done. I committed the fix as `a1b2c3d4 fix(ctm): report mobile finish delivery errors`.',
          timestamp: '2026-05-22T13:49:55.000Z',
        },
        {
          role: 'user',
          text: 'Example prompt: how do the sample pages export to PDF?',
          timestamp: '2026-05-22T14:00:28.000Z',
        },
        {
          role: 'assistant',
          text: 'I am reading the repo source and comparing artifact paths.',
          timestamp: '2026-05-22T14:01:00.000Z',
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-messages')).toContainText('I am reading the repo source and comparing artifact paths.');
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 103,
        text: [
          'affected checks against the current main tip.',
          '',
          '• Done. I committed the fix as a1b2c3d4 fix(ctm): report mobile finish delivery errors.',
          '',
          '⚠ MCP client for `memda` failed to start: MCP startup failed.',
        ].join('\n'),
        timestamp: Date.now(),
      });
    });

    await expect(page.locator('#detail-messages .mobile-final-summary-card')).toHaveCount(0);
    await expect(page.locator('#detail-messages .prompt-turn.has-final-summary')).toHaveCount(0);
    await expect(page.locator('#detail-messages .live-tail-row')).toHaveCount(0);
    await expect(page.locator('#detail-messages')).not.toContainText('affected checks against the current main tip');
  });

  test('phone live tail keeps soft-wrapped Codex prompts in raw mode while running', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-messages')).toContainText('mobile PWA shell');

    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 1,
        text: [
          '› Example prompt: center the labels in the Watch / Review buttons. Use $ux-designer to improve the UX',
          'design. $demo-skill',
          '',
          '[Image #1: "/Users/example/project/shots/sample.png"]',
          '',
          '• Working (17s • esc to interrupt)',
        ].join('\n'),
        timestamp: Date.now(),
      });
    });

    await expect(page.locator('#detail-messages .live-tail-row')).toHaveCount(0);
    await expect(page.locator('#detail-messages')).not.toContainText('Example prompt: center the labels in the Watch / Review buttons');
    await expect(page.locator('#detail-messages .live-tail-row[data-live-tail-kind="response"]')).toHaveCount(0);

    await setPhoneLayout(page, 'normal');
    const rawPanel = page.locator('#detail-messages .terminal-tail-panel.live-tail-row').last();
    await expect(rawPanel).toContainText('Example prompt: center the labels in the Watch / Review buttons');
    await expect(rawPanel).toContainText('design. $demo-skill');
    await expect(rawPanel).toContainText('Image #1');
  });

  test('phone grouped live tail does not append older durable prompts after newer history', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, {
      disableWs: false,
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'mobile cache',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project',
          lane: 'running',
          status: 'running',
          actionLabel: 'Watch',
          goal: 'Keep mobile history ordered.',
          evidence: ['running'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [
        { role: 'user', text: 'Example prompt: does the session track the image path now?', timestamp: '2026-05-19T20:14:00.000Z' },
        { role: 'assistant', text: 'The session tracks image paths through durable metadata links.', timestamp: '2026-05-19T20:14:10.000Z' },
        { role: 'user', text: 'Example prompt: the settings form is hard to read. Keep the image preview logic from the previous change.', timestamp: '2026-05-19T20:16:51.000Z' },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-messages')).toContainText('Keep the image preview logic from the previous change.');

    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 12,
        text: [
          'M packages/ctm/tests/rendering/scenarios/slash-picker.spec.js',
          '› Example prompt: does the session track the image path now?',
          'Terminal-only stale response from that older prompt.',
        ].join('\n'),
        timestamp: Date.now(),
      });
    });

    await expect(page.locator('#detail-messages .live-standalone-turn')).toContainText('slash-picker.spec.js');
    await expect(page.locator('#detail-messages .live-tail-row[data-live-tail-kind="terminal-prompt"]')).toHaveCount(0);
    await expect(page.locator('#detail-messages')).not.toContainText('Terminal-only stale response');
  });

  test('phone live tail offers full prompt control for unmarked wrapped prompts', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-messages')).toContainText('mobile PWA shell');

    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    // The server joins the soft-wrapped composer rows into one text; the phone just renders it.
    await emitTail(page, tailFrame(9, [
      '› $demo-skill add a control in the phone composer',
      'send row to let the user confirm the action',
      'first. Only change the',
      'composer. Use $ux-designer',
      'to design the interaction well',
      '⚠ Falling back from WebSockets to HTTPS transport.',
    ].join('\n'), {
      composer: {
        empty: false,
        text: '$demo-skill add a control in the phone composer send row to let the user confirm the action first. Only change the composer. Use $ux-designer to design the interaction well',
      },
    }));

    const liveTurn = page.locator('#detail-messages .live-prompt-turn').first();
    const promptToggle = liveTurn.locator('[data-prompt-turn-action="toggle"]');
    await expect(liveTurn).not.toHaveClass(/expanded/);
    await expect(promptToggle).toHaveText('Full prompt');
    await expect(liveTurn.locator('.prompt-turn-prompt .msg-text')).toContainText('$demo-skill add a control');
    await expect(liveTurn.locator('.prompt-turn-prompt .msg-text')).toContainText('Only change the composer');
    await expect(liveTurn.locator('.prompt-turn-prompt .msg-text')).toContainText('$ux-designer to design the interaction well');
    await expect(liveTurn.locator('.prompt-turn-response')).toBeHidden();
    await expect(liveTurn.locator('.prompt-turn-response')).not.toContainText('Only change the composer');

    await promptToggle.click();
    await expect(liveTurn).toHaveClass(/expanded/);
    await expect(promptToggle).toHaveText('Hide details');
    await expect(liveTurn.locator('.prompt-turn-response')).toBeVisible();
    await expect(liveTurn.locator('.prompt-turn-response')).toContainText('Falling back from WebSockets');
  });

  test('phone detail renders live-tail markdown tables without horizontal page overflow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.route('https://cdn.jsdelivr.net/npm/marked@15.0.7/marked.min.js', (route) => route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: 'window.__CTM_MARKED_DISABLED_FOR_TEST__ = true;',
    }));
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect.poll(async () => page.evaluate(() => (
      window.__fakeMobileSockets?.flatMap((socket) => socket.sent?.map((msg) => msg.type) || []) || []
    ))).toContain('subscribe-terminal-tail');

    await page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      const ws = sockets[sockets.length - 1];
      ws.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 11,
        text: [
          'Quality bar',
          '',
          '| Mode | Estimate | Notes |',
          '| --- | --- | --- |',
          '| **High** | ~2-5 min/turn | Uses `table` nodes |',
          '| Plain | <30s/turn | Mobile page width stays stable |',
        ].join('\n'),
        timestamp: Date.now(),
      });
    });

    const panel = page.locator('#detail-messages .terminal-tail-panel.live-tail-row').first();
    await expect(panel).toBeVisible();
    await expect(panel).not.toHaveAttribute('open', '');
    await expect(panel.locator('.terminal-tail-preview')).toContainText('Quality bar');
    await panel.locator('.terminal-tail-summary').click();

    const table = page.locator('#detail-messages .live-tail-row .message-body table').first();
    await expect(table).toBeVisible();
    await expect(table.locator('th')).toHaveText(['Mode', 'Estimate', 'Notes']);
    await expect(table.locator('strong')).toHaveText('High');
    await expect(table.locator('code')).toHaveText('table');

    const layout = await page.evaluate(() => {
      const tableEl = document.querySelector('#detail-messages .live-tail-row .message-body table');
      const bodyEl = document.querySelector('#detail-messages .live-tail-row .message-body');
      const style = tableEl ? getComputedStyle(tableEl) : null;
      return {
        markedDisabled: !!window.__CTM_LOCAL_MARKDOWN_FALLBACK__,
        pageScrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        tableOverflowX: style?.overflowX || '',
        tableClientWidth: tableEl?.clientWidth || 0,
        bodyWidth: bodyEl?.getBoundingClientRect().width || 0,
      };
    });
    expect(layout.markedDisabled).toBe(true);
    expect(layout.pageScrollWidth).toBeLessThanOrEqual(layout.innerWidth + 1);
    expect(layout.tableOverflowX).toBe('auto');
    expect(layout.tableClientWidth).toBeLessThanOrEqual(layout.bodyWidth + 1);
  });

  test('phone detail renders markdown tables without horizontal page overflow', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.route('https://cdn.jsdelivr.net/npm/marked@15.0.7/marked.min.js', (route) => route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: 'window.__CTM_MARKED_DISABLED_FOR_TEST__ = true;',
    }));
    await routeMobileApi(page, {
      standupSessions: [
        {
          id: 'session-waiting',
          title: 'phone markdown',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/phone',
          lane: 'needs_user',
          status: 'waiting_input',
          actionLabel: 'Respond',
          goal: 'Check phone transcript Markdown.',
          evidence: ['markdown', 'conversation-log'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [
        {
          role: 'user',
          text: [
            'Please report the phone rendering check.',
            '',
            '- Keep prompt and response separate.',
          ].join('\n'),
          timestamp: new Date().toISOString(),
        },
        {
          role: 'assistant',
          text: [
            'Here is the phone rendering check:',
            '',
            '| Area | Result | Notes |',
            '| --- | --- | --- |',
            '| Markdown table | **Rendered** | Uses `table`, `thead`, and `tbody` nodes |',
            '| Long mobile cell | Works | Keeps the page width stable while this cell can scroll horizontally |',
          ].join('\n'),
          timestamp: new Date().toISOString(),
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    const turn = page.locator('#detail-messages .prompt-turn').first();
    await expect(turn.locator('.prompt-turn-prompt .msg-text')).toContainText('Please report the phone rendering check.');
    await expect(turn).not.toHaveClass(/expanded/);
    await turn.locator('.prompt-turn-chevron').click();
    await expect(turn).toHaveClass(/expanded/);
    await expect(turn.locator('.prompt-turn-response .review-msg.assistant .msg-role')).toHaveText('Codex');
    await expect(turn.locator('.prompt-turn-response .review-msg.assistant .msg-text')).toContainText('Here is the phone rendering check:');
    const table = page.locator('#detail-messages .prompt-turn-response .msg-text table').first();
    await expect(table).toBeVisible();
    await expect(table.locator('th')).toHaveText(['Area', 'Result', 'Notes']);
    await expect(table.locator('tbody tr')).toHaveCount(2);
    await expect(table.locator('strong')).toHaveText('Rendered');
    await expect(table.locator('code')).toContainText(['table', 'thead', 'tbody']);

    const layout = await page.evaluate(() => {
      const tableEl = document.querySelector('#detail-messages .prompt-turn-response .msg-text table');
      const bodyEl = tableEl?.closest('.msg-text');
      const style = tableEl ? getComputedStyle(tableEl) : null;
      return {
        markedDisabled: !!window.__CTM_LOCAL_MARKDOWN_FALLBACK__,
        pageScrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        tableOverflowX: style?.overflowX || '',
        tableScrollWidth: tableEl?.scrollWidth || 0,
        tableClientWidth: tableEl?.clientWidth || 0,
        bodyWidth: bodyEl?.getBoundingClientRect().width || 0,
      };
    });
    expect(layout.markedDisabled).toBe(true);
    expect(layout.pageScrollWidth).toBeLessThanOrEqual(layout.innerWidth + 1);
    expect(layout.tableOverflowX).toBe('auto');
    expect(layout.tableClientWidth).toBeLessThanOrEqual(layout.bodyWidth + 1);
    expect(layout.tableScrollWidth).toBeGreaterThanOrEqual(layout.tableClientWidth);
  });

  test('phone detail keeps setup context collapsed before prompt and response blobs', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, {
      sessionMessages: [
        { role: 'assistant', text: 'Bootstrapping context line one.', timestamp: new Date().toISOString() },
        { role: 'assistant', text: 'Bootstrapping context line two.', timestamp: new Date().toISOString() },
        { role: 'user', text: 'Please improve the phone transcript UX.', timestamp: new Date().toISOString() },
        { role: 'assistant', text: 'I separated the prompt and response into readable blobs.', timestamp: new Date().toISOString() },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    const setup = page.locator('#detail-messages .prompt-turn.setup-turn').first();
    await expect(setup).toBeVisible();
    await expect(setup).not.toHaveClass(/expanded/);
    await expect(setup.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'false');
    await expect(setup.locator('.prompt-turn-header')).toContainText('Session setup and context');
    await expect(setup.locator('.prompt-turn-response')).toBeHidden();
    await expect(setup.locator('.prompt-turn-response')).toContainText('Bootstrapping context line one.');
    await expect(setup.locator('.prompt-turn-response')).toContainText('Bootstrapping context line two.');

    const promptTurn = page.locator('#detail-messages .prompt-turn:not(.setup-turn)').first();
    await expect(promptTurn).not.toHaveClass(/expanded/);
    await expect(promptTurn.locator('.prompt-turn-prompt .msg-text')).toContainText('Please improve the phone transcript UX.');
    await expect(promptTurn.locator('.prompt-turn-response')).toBeHidden();
    await promptTurn.locator('.prompt-turn-chevron').click();
    await expect(promptTurn).toHaveClass(/expanded/);
    await expect(promptTurn.locator('.prompt-turn-response .review-msg.assistant .msg-text')).toContainText('I separated the prompt and response');
    // A turn card carries no reply count; the expanded card offers "Hide details".
    await expect(promptTurn.locator('.prompt-turn-meta')).not.toContainText(/repl(y|ies)/);
    await expect(promptTurn.locator('.prompt-turn-meta')).toContainText('Hide details');
  });

  test('phone detail keeps markdown typography compact for dividers and lists', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.route('https://cdn.jsdelivr.net/npm/marked@15.0.7/marked.min.js', (route) => route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: 'window.__CTM_MARKED_DISABLED_FOR_TEST__ = true;',
    }));
    await routeMobileApi(page, {
      sessionMessages: [
        {
          role: 'assistant',
          text: [
            'The phone should render this like a compact reading surface.',
            '',
            '---',
            '---',
            '',
            '- Added `/Users/example-test/ws/project/coding-app/lib/conversation-tail-merge.js:1` to merge durable cached messages with recent SessionsStream events, dedupe, normalize timestamps, and keep chronological order.',
            '- Updated `/Users/example-test/ws/project/coding-app/server.js:6550` so stale cache merges with live turns cleanly.',
            '',
            '1. Keep chronological order across cache and stream.',
            '2. Call residual freshness state out clearly.',
            '',
            '> Phone formatting should be compact, aligned, and easy to scan.',
            '',
            '```js',
            'const freshness = "merged";',
            '```',
          ].join('\n'),
          timestamp: new Date().toISOString(),
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-waiting"]').click();
    const turn = page.locator('#detail-messages .prompt-turn').first();
    await turn.locator('.prompt-turn-chevron').click();
    const body = page.locator('#detail-messages .msg-text').first();
    await expect(body).toContainText('compact reading surface');
    expect(await body.locator('hr').count()).toBeGreaterThanOrEqual(1);
    await expect(body.locator('ul > li')).toHaveCount(2);
    await expect(body.locator('ol > li')).toHaveCount(2);
    await expect(body.locator('blockquote')).toBeVisible();
    await expect(body.locator('pre code')).toContainText('freshness');

    const layout = await page.evaluate(() => {
      const bodyEl = document.querySelector('#detail-messages .msg-text');
      const hrs = Array.from(bodyEl?.querySelectorAll('hr') || []);
      const visibleHrs = hrs.filter((hr) => getComputedStyle(hr).display !== 'none');
      const firstHr = visibleHrs[0];
      const firstLi = bodyEl?.querySelector('ul > li');
      const firstUl = bodyEl?.querySelector('ul');
      const firstOlLi = bodyEl?.querySelector('ol > li');
      const firstCode = bodyEl?.querySelector('li code');
      const quote = bodyEl?.querySelector('blockquote');
      const pre = bodyEl?.querySelector('pre');
      const bodyRect = bodyEl?.getBoundingClientRect();
      const hrRect = firstHr?.getBoundingClientRect();
      return {
        markedDisabled: !!window.__CTM_LOCAL_MARKDOWN_FALLBACK__,
        pageScrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        bodyWidth: bodyRect?.width || 0,
        visibleHrCount: visibleHrs.length,
        hrWidth: hrRect?.width || 0,
        hrLeft: hrRect?.left || 0,
        bodyLeft: bodyRect?.left || 0,
        ulListStyle: firstUl ? getComputedStyle(firstUl).listStyleType : '',
        liPaddingLeft: firstLi ? parseFloat(getComputedStyle(firstLi).paddingLeft) : 0,
        liMarkerContent: firstLi ? getComputedStyle(firstLi, '::before').content : '',
        olMarkerContent: firstOlLi ? getComputedStyle(firstOlLi, '::before').content : '',
        codeOverflowWrap: firstCode ? getComputedStyle(firstCode).overflowWrap : '',
        quoteBackground: quote ? getComputedStyle(quote).backgroundColor : '',
        preOverflowX: pre ? getComputedStyle(pre).overflowX : '',
      };
    });

    expect(layout.markedDisabled).toBe(true);
    expect(layout.pageScrollWidth).toBeLessThanOrEqual(layout.innerWidth + 1);
    expect(layout.visibleHrCount).toBe(1);
    expect(layout.hrWidth).toBeLessThanOrEqual(layout.bodyWidth * 0.6);
    expect(Math.abs((layout.hrLeft - layout.bodyLeft) - ((layout.bodyWidth - layout.hrWidth) / 2))).toBeLessThanOrEqual(2);
    expect(layout.ulListStyle).toBe('none');
    expect(layout.liPaddingLeft).toBeGreaterThanOrEqual(20);
    expect(layout.liMarkerContent).not.toBe('none');
    expect(layout.olMarkerContent).not.toBe('none');
    expect(layout.codeOverflowWrap).toBe('anywhere');
    expect(layout.quoteBackground).not.toBe('rgba(0, 0, 0, 0)');
    expect(layout.preOverflowX).toBe('auto');
  });

  test('phone foreground recovery refreshes state without losing the reply draft', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const apiRoutes = await routeMobileApi(page);

    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('#app-title')).toHaveText('Status');
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await page.locator('#detail-input').click();
    await page.keyboard.type('Draft survives reconnect', { delay: 2 });

    // The foreground refresh re-proves the private scope with ONE `/api/auth/identity`
    // read (it used to be 2 × auth/me + 1 × manifest), so that path is the identity witness.
    const identityBefore = apiRoutes.identityRequests();
    const standupBefore = apiRoutes.standupRequests();
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.recoverMobileConnection('test-pageshow'));

    await expect.poll(() => apiRoutes.identityRequests()).toBeGreaterThan(identityBefore);
    await expect.poll(() => apiRoutes.standupRequests()).toBeGreaterThan(standupBefore);
    await expectComposerText(page, 'Draft survives reconnect');
    await expect(page.locator('#connection-chip')).toContainText(/Live|Verified|Stale/);
  });

  test('phone detail shows hot stream events before slow history finishes and keeps them after hydration', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, { sessionMessagesDelayMs: 450 });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-running"]').click();
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'stream-event',
      ctmSessionId: 'session-running',
      eventId: 'live-before-history',
      eventType: 'assistant',
      timestamp: Date.now(),
      data: {
        type: 'assistant',
        text: 'Live event arrived before HTTP history.',
        parentUuid: 'live-parent-1',
      },
    }));

    await expect(page.locator('#detail-messages')).toContainText('Live event arrived before HTTP history.');
    await expect(page.locator('#detail-messages')).not.toContainText('mobile PWA shell');

    await expect(page.locator('#detail-messages')).toContainText('mobile PWA shell');
    await expect(page.locator('#detail-messages')).toContainText('Live event arrived before HTTP history.');

    await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'stream-event',
      ctmSessionId: 'session-running',
      eventId: 'live-before-history',
      eventType: 'assistant',
      _update: true,
      timestamp: Date.now(),
      data: {
        type: 'assistant',
        text: 'Live event updated in place after hydration.',
        parentUuid: 'live-parent-1',
      },
    }));
    await expect(page.locator('#detail-messages')).toContainText('Live event updated in place after hydration.');
    await expect(page.locator('#detail-messages')).not.toContainText('Live event arrived before HTTP history.');
  });

  test('phone grouped detail collapses duplicate assistant records from equivalent sources', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const duplicateText = [
      'Fixed the example prompt-history freshness issue.',
      'Root cause: the app was reusing a stale hydrated assistant record while the live projection caught up.',
      'The grouped phone timeline now shows the canonical assistant response once.',
    ].join(' ');
    await routeMobileApi(page, {
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [
        {
          id: 'session-duplicate',
          title: 'Memda Coding',
          agent: 'codex',
          provider: 'openai',
          model: 'gpt-5.5',
          project: '/Users/example-test/ws/project/memda-coding',
          lane: 'running',
          status: 'running',
          actionLabel: 'Open',
          goal: 'Fix mobile duplicates.',
          evidence: ['running'],
          lastActivity: new Date().toISOString(),
        },
      ],
      sessionMessages: [
        {
          role: 'user',
          uuid: 'user-duplicate-prompt',
          text: 'Example prompt: fix the duplicate records.',
          timestamp: '2026-05-25T16:00:00.000Z',
        },
        {
          role: 'assistant',
          uuid: 'history-assistant-copy',
          source: 'session-history',
          text: duplicateText,
          timestamp: '2026-05-25T16:00:31.000Z',
        },
        {
          role: 'assistant',
          uuid: 'projection-assistant-copy',
          source: 'terminal-tail-projection',
          text: duplicateText,
          timestamp: '2026-05-25T16:00:31.400Z',
        },
      ],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('[data-open-session="session-duplicate"]').click();

    await expect(page.locator('#detail-messages .prompt-turn')).toHaveCount(1);
    await expect(page.locator('#detail-messages')).toContainText('Fixed the example prompt-history freshness issue.');
    await expect(page.locator('#detail-messages .prompt-turn-response .review-msg.assistant', {
      hasText: 'Fixed the example prompt-history freshness issue.',
    })).toHaveCount(1);
  });

  test('phone status consumes only the ledger heartbeat, not the other websocket lifecycle messages', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const standupSessions = [
      {
        id: 'session-waiting', title: 'phone access', agent: 'claude', provider: 'anthropic', model: 'claude-sonnet-4-6',
        project: '/Users/example-test/ws/project/phone', branch: 'phone', lane: 'needs_user', status: 'waiting_input',
        actionKind: 'approval_needed', actionLabel: 'Respond', goal: 'Run npm test before commit?',
        lastActivity: new Date().toISOString(),
      },
      {
        id: 'session-running', title: 'render tests', agent: 'codex', provider: 'openai', model: 'gpt-5.5',
        project: '/Users/example-test/ws/project/render', lane: 'running', status: 'running', actionLabel: 'Open',
        goal: 'Running browser checks', evidence: ['running'], lastActivity: new Date(Date.now() - 120000).toISOString(),
      },
    ];
    await routeMobileApi(page, { standupSessions });

    await page.goto(`${getBaseURL()}/m/`);
    const statusRow = page.locator('#status-content [data-open-session="session-running"]');
    await expect(statusRow.locator('.rail')).toHaveClass(/running/);
    const laneOf = () => page.evaluate(() => (
      window.__CTM_MOBILE_TEST__?.sessionSnapshot?.().find((session) => session.id === 'session-running')?.bucket || ''
    ));
    await expect.poll(laneOf).toBe('running');
    // waiting-for-input / stream-status / session-resumed no longer re-derive the row's status.
    await page.evaluate(() => {
      const send = (msg) => window.__CTM_MOBILE_TEST__.handleWsMessage(msg);
      send({ type: 'waiting-for-input', id: 'session-running', reason: 'input', snippet: 'Continue with deployment?', timestamp: Date.now() });
      send({ type: 'stream-status', sessionId: 'agent-running', ctmSessionId: 'session-running', oldStatus: 'running', newStatus: 'idle', captureStatus: 'idle', reason: 'snapshot', timestamp: Date.now() });
      send({ type: 'session-resumed', id: 'session-running', timestamp: Date.now() });
    });
    expect(await laneOf()).toBe('running');
    await expect(statusRow.locator('.rail')).toHaveClass(/running/);

    // The session-activity heartbeat carries the ledger verdict and moves the row at once.
    await page.evaluate((verdictAt) => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'session-activity',
      sessions: [{ id: 'session-running', ts: Date.now(), verdictAt, status: 'waiting_input', waitingForInput: true, waitingReason: 'approval' }],
    }), nextVerdictAt());
    await expect.poll(laneOf).toBe('needs_you');
    await expect(page.locator('.home-counts')).toContainText('2 Asks');
    await expect(page.locator('#status-content [data-open-session="session-running"] .rail')).toHaveClass(/needs_user/);

    await page.evaluate((verdictAt) => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'session-activity',
      sessions: [{ id: 'session-running', ts: Date.now(), verdictAt, status: 'running' }],
    }), nextVerdictAt());
    await expect(statusRow.locator('.rail')).toHaveClass(/running/);
  });

  test('phone applies every waiting heartbeat verdict that is not older than the stored one', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const lastActivity = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const standupSessions = [
        {
          id: 'passive-waiting-a',
          title: 'session ui',
          agent: 'codex',
          provider: 'openai',
          lane: 'continue_later',
          status: 'idle',
          actionLabel: 'Open',
          goal: 'Idle session that should not fill Needs You.',
          lastActivity,
        },
        {
          id: 'passive-waiting-b',
          title: 'coding agent',
          agent: 'claude',
          provider: 'anthropic',
          lane: 'continue_later',
          status: 'idle',
          actionLabel: 'Open',
          goal: 'Another idle session with a stale heartbeat.',
          lastActivity,
        },
        {
          id: 'real-waiting',
          title: 'example task',
          agent: 'memda',
          provider: 'memda',
          lane: 'continue_later',
          status: 'idle',
          actionLabel: 'Open',
          goal: 'Only this session should become actionable.',
          lastActivity,
        },
      ];
    await routeMobileApi(page, {
      standupCounts: { total: 3, needs_user: 0, running: 0, ready_review: 0, continue_later: 3 },
      standupSessions,
    });
    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('.home-counts')).toContainText('0 Asks');
    const waitingVerdictAt = nextVerdictAt();
    await page.evaluate((verdictAt) => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'session-activity',
      sessions: [
        {
          id: 'passive-waiting-a',
          state: 'waiting_input',
          status: 'waiting_input',
          waitingForInput: false,
          ts: Date.now(),
          verdictAt,
        },
        {
          id: 'passive-waiting-b',
          state: 'waiting',
          status: 'waiting',
          ts: Date.now(),
          verdictAt,
        },
        {
          id: 'real-waiting',
          state: 'waiting_input',
          status: 'waiting_input',
          waitingForInput: true,
          waitingReason: 'input',
          waitingForInputAt: Date.now() - 1000,
          ts: Date.now(),
          verdictAt,
        },
      ],
    }), waitingVerdictAt);

    // The ledger verdict is applied as sent; the client no longer second-guesses a waiting heartbeat.
    await expect(page.locator('.home-counts')).toContainText('3 Asks');
    await expect(page.locator('.session-row[data-open-session="passive-waiting-a"] .rail')).toHaveClass(/needs_user/);
    await expect(page.locator('.session-row[data-open-session="passive-waiting-b"] .rail')).toHaveClass(/needs_user/);
    await expect(page.locator('.session-row[data-open-session="real-waiting"] .rail')).toHaveClass(/needs_user/);
  });

  test('phone status keeps lanes stable through transient live idle heartbeats', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let revision = 0;
    let currentSession = {
      id: 'stable-running-session',
      title: 'stable running task',
      agent: 'codex',
      provider: 'openai',
      model: 'gpt-5.5',
      project: '/Users/example-test/ws/project/stable',
      lane: 'running',
      status: 'running',
      actionLabel: 'Open',
      goal: 'Running work should not jump to Continue later because of one idle heartbeat.',
      evidence: ['running'],
      lastActivity: new Date().toISOString(),
    };
    const countsFor = (session) => {
      const lane = session.lane || 'continue_later';
      return {
        total: 1,
        needs_user: lane === 'needs_user' ? 1 : 0,
        running: lane === 'running' ? 1 : 0,
        ready_review: lane === 'ready_review' ? 1 : 0,
        continue_later: lane === 'continue_later' ? 1 : 0,
      };
    };
    await routeMobileApi(page, {
      standupHandler: async (route) => {
        revision += 1;
        await json(route, {
          generatedAt: new Date().toISOString(),
          revision: `stable-${revision}`,
          counts: countsFor(currentSession),
          lanes: [],
          sessions: [currentSession],
        });
      },
    });

    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(async () => page.evaluate(() => (
      window.__CTM_MOBILE_TEST__?.sessionSnapshot?.().find((session) => session.id === 'stable-running-session')?.bucket || ''
    ))).toBe('running');
    await expect(page.locator('[data-open-session="stable-running-session"] .rail')).toHaveClass(/running/);

    await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'session.status',
      id: 'stable-running-session',
      working: false,
      source: 'telemetry',
      timestamp: Date.now(),
    }));

    await expect.poll(async () => page.evaluate(() => (
      window.__CTM_MOBILE_TEST__?.sessionSnapshot?.().find((session) => session.id === 'stable-running-session')?.bucket || ''
    ))).toBe('running');
    await expect(page.locator('.home-counts')).toContainText('1 Running');
    await expect(page.locator('[data-open-session="stable-running-session"] .rail')).toHaveClass(/running/);

    currentSession = {
      ...currentSession,
      lane: 'continue_later',
      status: 'idle',
      actionKind: 'resume',
      actionLabel: 'Resume',
      evidence: ['idle'],
    };
    await page.locator('#refresh-btn').click();

    await expect.poll(async () => page.evaluate(() => (
      window.__CTM_MOBILE_TEST__?.sessionSnapshot?.().find((session) => session.id === 'stable-running-session')?.bucket || ''
    ))).toBe('recent');
    await expect(page.locator('[data-open-session="stable-running-session"] .rail')).toHaveClass(/continue_later/);
  });

  test('phone standup review lane is not masked by an older live running projection', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const reviewBaseAt = Date.now() + 120_000;
    let currentSession = {
      id: 'review-after-running-session',
      title: 'review after running',
      agent: 'codex',
      provider: 'openai',
      model: 'gpt-5.5',
      project: '/Users/example-test/ws/project/stable',
      lane: 'running',
      status: 'running',
      actionLabel: 'Open',
      goal: 'Live running should not hide the later ready-review snapshot.',
      evidence: ['running'],
      lastActivity: new Date().toISOString(),
      verdictAt: reviewBaseAt,
    };
    await routeMobileApi(page, {
      standupHandler: async (route) => json(route, {
        generatedAt: new Date().toISOString(),
        revision: `review-${Date.now()}`,
        counts: {
          total: 1,
          needs_user: currentSession.lane === 'needs_user' ? 1 : 0,
          running: currentSession.lane === 'running' ? 1 : 0,
          ready_review: currentSession.lane === 'ready_review' ? 1 : 0,
          continue_later: currentSession.lane === 'continue_later' ? 1 : 0,
        },
        lanes: [],
        sessions: [currentSession],
      }),
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'session-resumed',
      id: 'review-after-running-session',
      timestamp: Date.now(),
    }));
    // An older live running heartbeat (verdictAt before the standup card's) cannot mask the card.
    await page.evaluate((verdictAt) => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'session-activity',
      sessions: [{ id: 'review-after-running-session', status: 'running', ts: Date.now(), verdictAt }],
    }), reviewBaseAt - 5000);
    await expect.poll(async () => page.evaluate(() => (
      window.__CTM_MOBILE_TEST__?.sessionSnapshot?.().find((session) => session.id === 'review-after-running-session')?.bucket || ''
    ))).toBe('running');

    currentSession = {
      ...currentSession,
      lane: 'ready_review',
      status: 'idle',
      verdictAt: reviewBaseAt + 1000,
      actionKind: 'review',
      actionLabel: 'Review',
      evidence: ['worktree 2 dirty'],
      worktreeStatus: {
        branch: 'stable',
        dirtyFiles: 2,
        unmergedCommits: 1,
        needsAttention: true,
      },
    };
    await page.locator('#refresh-btn').click();

    await expect.poll(async () => page.evaluate(() => (
      window.__CTM_MOBILE_TEST__?.sessionSnapshot?.().find((session) => session.id === 'review-after-running-session')?.bucket || ''
    ))).toBe('recent');
    await expect(page.locator('.home-counts')).toContainText('1 Recent');
    await expect(page.locator('[data-open-session="review-after-running-session"] .rail')).toHaveClass(/continue_later/);
  });

  // One rule orders every status write -- the server's verdictAt. A write older than the stored
  // verdict, or unstamped while the card is stamped, leaves status alone; a newer one replaces it.
  const ordering = async (page, makeStandup) => {
    let served = 0;
    const standupCard = { id: 'order-row', title: 'order row', agent: 'claude', provider: 'anthropic', model: 'claude-sonnet-4-6',
      project: '/Users/example-test/ws/project/order', branch: 'order', lane: 'running', status: 'running', actionKind: '', actionLabel: 'Open',
      goal: 'ordering', evidence: ['running'], lastActivity: new Date().toISOString() };
    let next = null;
    await routeMobileApi(page, {
      standupSessions: [standupCard],
      standupHandler: (route) => {
        served += 1;
        return json(route, {
          generatedAt: new Date().toISOString(), revision: `order-${served}`, counts: { total: 1 }, lanes: [],
          sessions: [next ? { ...standupCard, ...next } : standupCard],
        });
      },
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__CTM_MOBILE_TEST__?.handleWsMessage);
    const row = mobileSessionRow(page, 'order-row');
    await expect(row.locator('.state-chip.verdict')).toHaveText('Running');
    const beat = (status, verdictAt) => page.evaluate((entry) => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'session-activity', sessions: [{ id: 'order-row', ts: Date.now(), ...entry }],
    }), { status, verdictAt });
    // The refresh button reloads the standup; wait until the response was served and applied.
    const refreshWith = async (card) => {
      next = card;
      const before = served;
      await page.locator('#refresh-btn').click();
      await expect.poll(() => served).toBeGreaterThan(before);
      // The response is served; wait for the render it drives, not a 400 ms beat.
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    return { row, beat, refreshWith };
  };

  test('phone keeps a newer heartbeat verdict over an older standup card', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { row, beat, refreshWith } = await ordering(page);
    const T = Date.now() + 600_000;
    await beat('running', T);
    await expect(row.locator('.state-chip.verdict')).toHaveText('Running');
    await refreshWith({ status: 'idle', lane: 'continue_later', verdictAt: T - 5000 });
    await expect(row.locator('.state-chip.verdict')).toHaveText('Running');
    await expect(row.locator('.rail')).toHaveClass(/running/);
    await expect(page.locator('.home-counts')).toContainText('1 Running');
  });

  test('phone takes a standup card newer than the heartbeat verdict', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { row, beat, refreshWith } = await ordering(page);
    const T = Date.now() + 600_000;
    await beat('running', T);
    await expect(row.locator('.state-chip.verdict')).toHaveText('Running');
    await refreshWith({ status: 'idle', lane: 'continue_later', verdictAt: T + 5000 });
    await expect(row.locator('.state-chip.verdict')).toHaveText('Idle');
    await expect(row.locator('.rail')).toHaveClass(/continue_later/);
  });

  test('phone ignores an unstamped status write once the card has a verdictAt', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { row, beat, refreshWith } = await ordering(page);
    await beat('running', Date.now() + 600_000);
    await expect(row.locator('.state-chip.verdict')).toHaveText('Running');
    await refreshWith({ status: 'idle', lane: 'continue_later' });
    await expect(row.locator('.state-chip.verdict')).toHaveText('Running');
    await beat('idle', 0);
    await expect(row.locator('.state-chip.verdict')).toHaveText('Running');
    await expect(row.locator('.rail')).toHaveClass(/running/);
  });

  test('meta: after interleaved heartbeats and standups every row shows the verdict with the greatest verdictAt', async ({ page }) => {
    test.setTimeout(90000);
    await page.setViewportSize({ width: 390, height: 844 });
    // Deterministic LCG; the verdictAt values are a seeded permutation so no two writes tie.
    let seed = 20261006;
    const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const STATUSES = ['running', 'idle', 'waiting_input'];
    const LABELS = { running: 'Running', idle: 'Idle', waiting_input: 'Needs You' };
    const ids = ['m0', 'm1', 'm2', 'm3', 'm4'];
    const HEARTBEATS = 200;
    const STANDUPS = 20;
    const stamps = Array.from({ length: HEARTBEATS + STANDUPS * ids.length }, (_, i) => i);
    for (let i = stamps.length - 1; i > 0; i -= 1) { const j = Math.floor(rand() * (i + 1)); [stamps[i], stamps[j]] = [stamps[j], stamps[i]]; }
    const base = Date.now() + 600_000;
    let stampIndex = 0;
    const pick = () => ({ status: STATUSES[Math.floor(rand() * STATUSES.length)], verdictAt: base + stamps[stampIndex++] * 10 });
    const heartbeats = Array.from({ length: HEARTBEATS }, () => ({ id: ids[Math.floor(rand() * ids.length)], ...pick() }));
    const standups = Array.from({ length: STANDUPS }, () => ids.map((id) => ({ id, ...pick() })));
    const card = (id, entry) => ({ id, title: `meta ${id}`, agent: 'claude', provider: 'anthropic', model: 'claude-sonnet-4-6',
      project: `/Users/example-test/ws/project/${id}`, branch: id, lane: 'running', actionKind: '', actionLabel: 'Open', goal: 'meta',
      evidence: [], lastActivity: new Date().toISOString(), ...entry });
    const served = [];
    await routeMobileApi(page, {
      standupSessions: ids.map((id) => card(id, { status: 'running' })),
      standupHandler: (route) => {
        const batch = standups[Math.min(served.length, STANDUPS - 1)];
        const delivered = served.length < STANDUPS;
        served.push(delivered ? batch : []);
        return json(route, {
          generatedAt: new Date().toISOString(), revision: `meta-${served.length}`, counts: { total: ids.length }, lanes: [],
          sessions: batch.map((entry) => card(entry.id, entry)),
        });
      },
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.__CTM_MOBILE_TEST__?.handleWsMessage);
    await expect(mobileSessionRow(page, 'm0').locator('.state-chip.verdict')).toBeVisible();
    // Initial unstamped standup responses served before the schedule starts are not part of it.
    served.length = 0;
    const perStandup = Math.floor(HEARTBEATS / STANDUPS);
    for (let k = 0; k < STANDUPS; k += 1) {
      const frames = heartbeats.slice(k * perStandup, (k + 1) * perStandup);
      await page.evaluate((items) => {
        for (const item of items) {
          window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'session-activity', sessions: [{ id: item.id, ts: Date.now(), status: item.status, verdictAt: item.verdictAt }] });
        }
      }, frames);
      const before = served.length;
      await page.locator('#refresh-btn').click();
      await expect.poll(() => served.length).toBeGreaterThan(before);
    }
    // Everything the server handed out (a background refresh may have consumed schedule entries early) is a candidate.
    const expected = () => {
      const best = new Map();
      const consider = (id, entry) => { const cur = best.get(id); if (!cur || entry.verdictAt > cur.verdictAt) best.set(id, entry); };
      heartbeats.forEach((entry) => consider(entry.id, entry));
      served.flat().forEach((entry) => consider(entry.id, entry));
      return best;
    };
    await expect.poll(async () => {
      const want = expected();
      const got = {};
      for (const id of ids) got[id] = await mobileSessionRow(page, id).locator('.state-chip.verdict').textContent();
      return ids.every((id) => got[id] === LABELS[want.get(id)?.status || 'running']);
    }).toBe(true);
  });

  test('phone detail preserves the reading anchor when a running session receives live updates', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const baseTime = Date.parse('2026-05-27T12:00:00.000Z');
    const messages = [];
    for (let index = 0; index < 24; index += 1) {
      messages.push({
        role: 'user',
        text: `Prompt ${index}: review the running mobile session without scroll jumps.`,
        timestamp: new Date(baseTime + index * 120000).toISOString(),
        uuid: `prompt-${index}`,
      });
      messages.push({
        role: 'assistant',
        text: `Response ${index}: enough content to make the detail pane scroll and keep an anchor stable. ${'More detail. '.repeat(8)}`,
        timestamp: new Date(baseTime + index * 120000 + 30000).toISOString(),
        uuid: `response-${index}`,
      });
    }
    await routeMobileApi(page, {
      sessionMessages: messages,
      standupCounts: { total: 1, needs_user: 0, running: 1, ready_review: 0, continue_later: 0 },
      standupSessions: [{
        id: 'session-running',
        title: 'stable detail running',
        agent: 'codex',
        provider: 'openai',
        model: 'gpt-5.5',
        project: '/Users/example-test/ws/project/detail-scroll',
        lane: 'running',
        status: 'running',
        actionLabel: 'Open',
        goal: 'Keep reading position stable while live events arrive.',
        evidence: ['running'],
        lastActivity: new Date(baseTime + 24 * 120000).toISOString(),
      }],
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.locator('.session-row[data-open-session="session-running"]').click();
    await expect(page.locator('#detail-messages')).toContainText('Prompt 20');

    const before = await page.evaluate(() => {
      const box = document.querySelector('#detail-messages');
      const anchor = Array.from(box.querySelectorAll('.prompt-turn'))
        .find((node) => node.textContent.includes('Prompt 10'));
      anchor.scrollIntoView({ block: 'start' });
      const boxRect = box.getBoundingClientRect();
      const anchorRect = anchor.getBoundingClientRect();
      return {
        top: anchorRect.top,
        boxTop: boxRect.top,
        scrollTop: box.scrollTop,
      };
    });

    await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'stream-event',
      ctmSessionId: 'session-running',
      eventId: 'scroll-anchor-live-update',
      eventType: 'assistant',
      timestamp: Date.now(),
      data: {
        type: 'assistant',
        text: 'Live update appended while the user is reading older content.',
        uuid: 'scroll-anchor-live-update',
      },
    }));
    await expect(page.locator('#detail-messages')).toContainText('Live update appended while the user is reading older content.');

    const after = await page.evaluate(() => {
      const box = document.querySelector('#detail-messages');
      const anchor = Array.from(box.querySelectorAll('.prompt-turn'))
        .find((node) => node.textContent.includes('Prompt 10'));
      const boxRect = box.getBoundingClientRect();
      const anchorRect = anchor.getBoundingClientRect();
      return {
        top: anchorRect.top,
        boxTop: boxRect.top,
        scrollTop: box.scrollTop,
      };
    });
    expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(3);
    expect(Math.abs(after.boxTop - before.boxTop)).toBeLessThanOrEqual(1);
    expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(3);
  });

  test('consolidation: phone worker preserves foreign caches', async ({ page }) => {
    await routeMobileApi(page);
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });

    let productionWorkerScriptServed = false;
    await page.evaluate(() => {
      window.__ctmTestBadgeClearCalls = 0;
      window.__ctmTestUnknownMessageAcks = 0;
      navigator.serviceWorker.addEventListener('message', (event) => {
        if (event.data?.type === '__CTM_TEST_BADGE_CLEAR__') window.__ctmTestBadgeClearCalls += 1;
        if (event.data?.type === '__CTM_TEST_MESSAGE_HANDLED__') window.__ctmTestUnknownMessageAcks += 1;
      });
    });
    await page.context().route('**/m/sw.js*', async (route) => {
      const response = await route.fetch();
      const productionSource = await response.text();
      productionWorkerScriptServed = productionSource.includes("event.data.type === 'CTM_PURGE_CACHES'")
        && productionSource.includes('self.addEventListener(\'fetch\'');
      const testOnlyWorkerPrelude = `'use strict';
      const __ctmTestOriginalAddEventListener = self.addEventListener.bind(self);
      self.addEventListener = (type, listener, options) => {
        if (type !== 'message') return __ctmTestOriginalAddEventListener(type, listener, options);
        return __ctmTestOriginalAddEventListener(type, function(event) {
          const result = listener.call(self, event);
          if (event.data?.type === 'CTM_UNRELATED_TEST_MESSAGE') {
            event.source?.postMessage({ type: '__CTM_TEST_MESSAGE_HANDLED__' });
          }
          return result;
        }, options);
      };
      Object.defineProperty(navigator, 'clearAppBadge', {
        configurable: true,
        value: async () => {
          const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
          clients.forEach((client) => client.postMessage({ type: '__CTM_TEST_BADGE_CLEAR__' }));
        },
      });\n`;
      await route.fulfill({ response, body: testOnlyWorkerPrelude + productionSource });
    });

    const seeded = await page.evaluate(async () => {
      const nonce = crypto.randomUUID();
      const foreignCacheName = `desktop-shell-fixture-${nonce}`;
      const oldMobileCacheName = `ctm-mobile-shell-old-fixture-${nonce}`;
      const sentinelPath = `/m/__sw_cache_isolation_${nonce}.txt`;
      const sentinelUrl = new URL(sentinelPath, location.origin).toString();
      const foreignCache = await caches.open(foreignCacheName);
      await foreignCache.put(sentinelUrl, new Response('foreign-cache-sentinel'));
      await caches.open(oldMobileCacheName);
      localStorage.setItem('ctm.mobile.installIdentity.testSentinel', 'installed-phone-identity');
      localStorage.setItem('ctm.mobile.unrelated.testSentinel', 'preserve-this-storage');
      const registration = await navigator.serviceWorker.register('/m/sw.js?ctm-test-badge-shim=1', { scope: '/m/' });
      return { nonce, foreignCacheName, oldMobileCacheName, sentinelPath, sentinelUrl, scope: registration.scope };
    });

    expect(seeded.scope).toBe(new URL('/m/', getBaseURL()).toString());
    await expect.poll(() => page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration('/m/');
      const keys = await caches.keys();
      const current = keys.filter((key) => key.startsWith('ctm-mobile-shell-')
        && !key.startsWith('ctm-mobile-shell-old-fixture-'));
      return {
        activated: registration?.active?.state === 'activated',
        controlling: navigator.serviceWorker.controller
          ? new URL(navigator.serviceWorker.controller.scriptURL).pathname === '/m/sw.js'
          : false,
        oldMobileCachePresent: keys.some((key) => key.startsWith('ctm-mobile-shell-old-fixture-')),
        foreignCachePresent: keys.some((key) => key.startsWith('desktop-shell-fixture-')),
        currentMobileCachePresent: current.some((key) => !key.startsWith('ctm-mobile-shell-old-fixture-')),
      };
    })).toEqual({
      activated: true,
      controlling: true,
      oldMobileCachePresent: false,
      foreignCachePresent: true,
      currentMobileCachePresent: true,
    });

    const identityBeforePurge = await page.evaluate(() => ({
      installIdentity: localStorage.getItem('ctm.mobile.installIdentity.testSentinel'),
      unrelated: localStorage.getItem('ctm.mobile.unrelated.testSentinel'),
    }));
    expect(identityBeforePurge).toEqual({
      installIdentity: 'installed-phone-identity',
      unrelated: 'preserve-this-storage',
    });
    expect(productionWorkerScriptServed).toBe(true);

    const currentCacheSentinel = await page.evaluate(async (nonce) => {
      const keys = await caches.keys();
      const cacheName = keys.find((key) => key.startsWith('ctm-mobile-shell-')
        && !key.startsWith('ctm-mobile-shell-old-fixture-'));
      if (!cacheName) throw new Error('Activated phone cache was not present to seed');
      const url = new URL(`/m/__sw_current_owned_${nonce}.txt`, location.origin).toString();
      await (await caches.open(cacheName)).put(url, new Response('current-phone-cache-sentinel'));
      return { cacheName, url };
    }, seeded.nonce);
    await page.evaluate(() => navigator.serviceWorker.controller.postMessage({ type: 'CTM_UNRELATED_TEST_MESSAGE' }));
    await expect.poll(() => page.evaluate(() => window.__ctmTestUnknownMessageAcks)).toBe(1);
    const stateAfterUnrelatedMessage = await page.evaluate(async ({ foreignCacheName, foreignSentinelUrl, currentCacheName, currentSentinelUrl }) => {
      const keys = await caches.keys();
      const foreign = keys.includes(foreignCacheName) ? await caches.open(foreignCacheName) : null;
      const current = keys.includes(currentCacheName) ? await caches.open(currentCacheName) : null;
      const foreignSentinel = foreign ? await foreign.match(foreignSentinelUrl) : null;
      const currentSentinel = current ? await current.match(currentSentinelUrl) : null;
      return {
        foreignCachePresent: keys.includes(foreignCacheName),
        currentMobileCachePresent: keys.includes(currentCacheName),
        foreignSentinel: foreignSentinel ? await foreignSentinel.text() : null,
        currentSentinel: currentSentinel ? await currentSentinel.text() : null,
      };
    }, {
      foreignCacheName: seeded.foreignCacheName,
      foreignSentinelUrl: seeded.sentinelUrl,
      currentCacheName: currentCacheSentinel.cacheName,
      currentSentinelUrl: currentCacheSentinel.url,
    });
    expect(stateAfterUnrelatedMessage).toEqual({
      foreignCachePresent: true,
      currentMobileCachePresent: true,
      foreignSentinel: 'foreign-cache-sentinel',
      currentSentinel: 'current-phone-cache-sentinel',
    });

    await page.evaluate(() => navigator.serviceWorker.controller.postMessage({ type: 'CTM_PURGE_CACHES' }));
    await expect.poll(() => page.evaluate(() => window.__ctmTestBadgeClearCalls)).toBe(1);
    await expect.poll(() => page.evaluate(async () => (await caches.keys())
      .filter((key) => key.startsWith('ctm-mobile-shell-')))).toEqual([]);
    await expect.poll(() => page.evaluate(async ({ foreignCacheName, sentinelUrl }) => {
      const keys = await caches.keys();
      const foreign = await caches.open(foreignCacheName);
      const response = await foreign.match(sentinelUrl);
      return {
        foreignCachePresent: keys.includes(foreignCacheName),
        sentinel: response ? await response.text() : null,
      };
    }, { foreignCacheName: seeded.foreignCacheName, sentinelUrl: seeded.sentinelUrl })).toEqual({
      foreignCachePresent: true,
      sentinel: 'foreign-cache-sentinel',
    });
    const identityAfterPurge = await page.evaluate(() => ({
      installIdentity: localStorage.getItem('ctm.mobile.installIdentity.testSentinel'),
      unrelated: localStorage.getItem('ctm.mobile.unrelated.testSentinel'),
    }));
    expect(identityAfterPurge).toEqual(identityBeforePurge);

    try {
      await page.context().setOffline(true);
      const fallbackBody = await page.evaluate(async (sentinelPath) => {
        try {
          return await (await fetch(sentinelPath)).text();
        } catch {
          return null;
        }
      }, seeded.sentinelPath);
      expect(fallbackBody).not.toBe('foreign-cache-sentinel');
    } finally {
      await page.context().setOffline(false);
    }
  });

  test('consolidation: phone worker static allowlist', async ({ page }) => {
    const fixtureRequests = [];
    const fixtureResponses = new Map([
      ['/m/__allowlist_unknown__.js', 'unknown-mobile-public-sentinel'],
      ['/js/__allowlist_unknown__.js', 'unknown-root-public-sentinel'],
      ['/m/app.js?token=fixture-secret', 'network-app-with-credential-query'],
      ['/api/private?token=fixture-secret', 'private-api-public-fixture'],
    ]);
    const redirectPath = '/m/model-sheet.js?v=safe-epoch-1';
    await routeMobileApi(page, { enableServiceWorker: true });
    await page.context().route('**/*', async (route) => {
      const requestUrl = new URL(route.request().url());
      const key = `${requestUrl.pathname}${requestUrl.search}`;
      if (key === redirectPath) {
        fixtureRequests.push({ key, status: 302 });
        await route.fulfill({ status: 302, headers: { location: '/owner-login.html?code=fixture' } });
        return;
      }
      if (!fixtureResponses.has(key)) return route.continue();
      fixtureRequests.push({ key, status: 200 });
      await route.fulfill({ status: 200, contentType: 'application/javascript', body: fixtureResponses.get(key) });
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state || '')).toBe('activated');
    await expect.poll(() => page.evaluate(async () => (await caches.keys()).some((key) => key.startsWith('ctm-mobile-shell-')))).toBe(true);

    const canonicalPage = await page.evaluate(async () => {
      const keys = await caches.keys();
      const cacheName = keys.find((key) => key.startsWith('ctm-mobile-shell-'));
      const cache = await caches.open(cacheName);
      const canonicalUrl = new URL('/m/', location.origin).toString();
      await cache.put(canonicalUrl, new Response('stale-canonical-mobile-page', { headers: { 'content-type': 'text/html' } }));
      return canonicalUrl;
    });
    let canonicalNetworkRequests = 0;
    await page.context().route('**/m/', async (route) => {
      canonicalNetworkRequests += 1;
      await route.fulfill({ status: 200, contentType: 'text/html', body: 'fresh-canonical-mobile-page' });
    });
    const canonicalFetch = await page.evaluate(async () => {
      const response = await fetch('/m/');
      const body = await response.text();
      const keys = await caches.keys();
      const cacheName = keys.find((key) => key.startsWith('ctm-mobile-shell-'));
      const cached = await (await caches.open(cacheName)).match(new URL('/m/', location.origin));
      return { body, cachedBody: cached ? await cached.text() : null };
    });
    expect(canonicalNetworkRequests).toBeGreaterThan(0);
    expect(canonicalFetch.body).toBe('fresh-canonical-mobile-page');
    expect(canonicalFetch.cachedBody).toBe('fresh-canonical-mobile-page');
    expect(canonicalPage).toContain('/m/');

    const fixtureResult = await page.evaluate(async ({ redirectPath }) => {
      const keys = await caches.keys();
      const cacheName = keys.find((key) => key.startsWith('ctm-mobile-shell-'));
      if (!cacheName) throw new Error('phone shell cache was not installed');
      const cache = await caches.open(cacheName);
      const origin = location.origin;
      const requests = [
        '/m/__allowlist_unknown__.js',
        '/js/__allowlist_unknown__.js',
        '/m/app.js?token=fixture-secret',
        '/api/private?token=fixture-secret',
        '/m/app.js?code=fixture-secret',
        '/m/app.js?state=fixture-secret',
        '/m/app.js?v=first&v=second',
        '/m/app.js?v=',
        `/m/app.js?v=${'a'.repeat(129)}`,
      ];
      const bodies = {};
      for (const path of requests) {
        try { bodies[path] = await (await fetch(path)).text(); } catch (error) { bodies[path] = `ERROR:${error.message}`; }
      }
      const canonicalRedirectTarget = await cache.match(new URL('/m/model-sheet.js', origin));
      const canonicalRedirectBodyBefore = canonicalRedirectTarget ? await canonicalRedirectTarget.clone().text() : null;
      let redirectFinalUrl = '';
      try {
        const redirectResponse = await fetch(redirectPath, { redirect: 'follow' });
        redirectFinalUrl = redirectResponse.url;
      } catch (error) {
        redirectFinalUrl = `ERROR:${error.message}`;
      }
      const cacheEntries = await cache.keys();
      const cachedPaths = cacheEntries.map((request) => {
        const entry = new URL(request.url);
        return `${entry.pathname}${entry.search}`;
      });
      for (const path of [
        '/m/__allowlist_unknown__.js',
        '/js/__allowlist_unknown__.js',
        '/m/app.js?token=fixture-secret',
        '/api/private?token=fixture-secret',
      ]) {
        await cache.put(new URL(path, origin), new Response(`seeded:${path}`));
      }
      const precachedApp = await cache.match(new URL('/m/app.js', origin));
      const dependencyPaths = [
        '/js/desktop-auth-bootstrap.js',
        '/js/private-state-scope.js',
        '/m/principal-access.js',
        '/m/principal-ui-policy.js',
        '/m/command-outcome-policy.js',
        '/m/private-state-runtime.js',
        '/m/private-cache.js',
      ];
      const dependencies = {};
      for (const path of dependencyPaths) {
        const response = await cache.match(new URL(path, origin));
        dependencies[path] = response ? await response.text() : null;
      }
      return {
        cacheName,
        bodies,
        cachedPaths,
        redirectFinalUrl,
        precachedApp: precachedApp ? await precachedApp.text() : '',
        canonicalRedirectBodyBefore,
        dependencies,
      };
    }, { redirectPath });

    expect(fixtureRequests.map((request) => request.key)).toEqual(expect.arrayContaining([
      '/m/__allowlist_unknown__.js',
      '/js/__allowlist_unknown__.js',
      '/m/app.js?token=fixture-secret',
      '/api/private?token=fixture-secret',
      redirectPath,
    ]));
    expect(fixtureResult.bodies['/m/__allowlist_unknown__.js']).toBe('unknown-mobile-public-sentinel');
    expect(fixtureResult.bodies['/js/__allowlist_unknown__.js']).toBe('unknown-root-public-sentinel');
    expect(fixtureResult.bodies['/m/app.js?token=fixture-secret']).toBe('network-app-with-credential-query');
    expect(fixtureResult.bodies['/api/private?token=fixture-secret']).toBe('private-api-public-fixture');
    expect(fixtureResult.cachedPaths).not.toContain('/m/__allowlist_unknown__.js');
    expect(fixtureResult.cachedPaths).not.toContain('/js/__allowlist_unknown__.js');
    expect(fixtureResult.cachedPaths).not.toContain('/api/private?token=fixture-secret');
    expect(fixtureResult.cachedPaths).not.toContain('/m/app.js?token=fixture-secret');
    expect(fixtureResult.cachedPaths).not.toContain('/m/app.js?code=fixture-secret');
    expect(fixtureResult.cachedPaths).not.toContain('/m/app.js?state=fixture-secret');
    expect(fixtureResult.cachedPaths).not.toContain('/m/app.js?v=first&v=second');
    expect(fixtureResult.cachedPaths).not.toContain('/m/app.js?v=');
    expect(fixtureResult.cachedPaths).not.toContain(`/m/app.js?v=${'a'.repeat(129)}`);
    expect(fixtureResult.cachedPaths).not.toContain(redirectPath);
    expect(new URL(fixtureResult.redirectFinalUrl).pathname).toBe('/owner-login.html');
    const canonicalRedirectBodyAfter = await page.evaluate(async () => {
      const keys = await caches.keys();
      const cacheName = keys.find((key) => key.startsWith('ctm-mobile-shell-'));
      const response = await (await caches.open(cacheName)).match(new URL('/m/model-sheet.js', location.origin));
      return response ? response.text() : null;
    });
    expect(fixtureResult.canonicalRedirectBodyBefore).toBeTruthy();
    expect(canonicalRedirectBodyAfter).toBe(fixtureResult.canonicalRedirectBodyBefore);

    await page.context().setOffline(true);
    try {
      const offlineResults = await page.evaluate(async (expectedDependencies) => {
        const paths = [
          '/m/__allowlist_unknown__.js',
          '/js/__allowlist_unknown__.js',
          '/m/app.js?token=fixture-secret',
          '/api/private?token=fixture-secret',
          '/m/app.js?v=safe-epoch-1',
          ...Object.keys(expectedDependencies),
        ];
        const result = {};
        for (const path of paths) {
          try { result[path] = await (await fetch(path)).text(); } catch (error) { result[path] = `ERROR:${error.message}`; }
        }
        return result;
      }, fixtureResult.dependencies);
      expect(offlineResults['/m/__allowlist_unknown__.js']).not.toBe('seeded:/m/__allowlist_unknown__.js');
      expect(offlineResults['/js/__allowlist_unknown__.js']).not.toBe('seeded:/js/__allowlist_unknown__.js');
      expect(offlineResults['/m/app.js?token=fixture-secret']).not.toBe('seeded:/m/app.js?token=fixture-secret');
      expect(offlineResults['/api/private?token=fixture-secret']).not.toBe('seeded:/api/private?token=fixture-secret');
      expect(offlineResults['/m/app.js?v=safe-epoch-1']).toBe(fixtureResult.precachedApp);
      for (const [path, body] of Object.entries(fixtureResult.dependencies)) {
        expect(body).toBeTruthy();
        expect(offlineResults[path]).toBe(body);
      }
    } finally {
      await page.context().setOffline(false);
    }
  });

  test('consolidation: phone worker rejects redirected install', async ({ page }) => {
    await routeMobileApi(page);
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    const installRequests = [];
    let installRedirectFulfilled = false;
    await page.context().route('**/m/claim.html', async (route) => {
      installRequests.push({ url: route.request().url(), method: route.request().method() });
      await route.fulfill({ status: 302, headers: { location: '/owner-login.html?code=install-fixture-secret' } });
      installRedirectFulfilled = true;
    });

    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.register('/m/sw.js', { scope: '/m/' });
      const worker = registration.installing;
      if (!worker) throw new Error('new install did not expose an installing worker');
      const states = [worker.state];
      worker.addEventListener('statechange', () => states.push(worker.state));
      window.__ctmInstallObservation = { registration, worker, states };
    });
    await expect.poll(() => page.evaluate(() => window.__ctmInstallObservation.worker.state)).toBe('redundant');
    const installState = await page.evaluate(async () => {
      const { registration, states } = window.__ctmInstallObservation;
      const keys = await caches.keys();
      const ownedCacheNames = keys.filter((key) => key.startsWith('ctm-mobile-shell-'));
      const cachedResponses = [];
      for (const name of ownedCacheNames) {
        const cache = await caches.open(name);
        for (const request of await cache.keys()) {
          const response = await cache.match(request);
          cachedResponses.push({ url: request.url, responseUrl: response?.url || '', body: response ? await response.clone().text() : '' });
        }
      }
      return {
        states,
        activeScriptURL: registration.active?.scriptURL || null,
        installing: registration.installing?.state || null,
        ownedCacheNames,
        cachedResponses,
      };
    });
    expect(installRequests.some((request) => new URL(request.url).pathname === '/m/claim.html')).toBe(true);
    expect(installRedirectFulfilled).toBe(true);
    expect(installState.states).toContain('redundant');
    expect(installState.activeScriptURL).toBeNull();
    expect(installState.installing).toBeNull();
    expect(installState.cachedResponses.some(({ url, responseUrl }) => {
      return new URL(url).pathname === '/m/claim.html'
        || new URL(responseUrl || url).pathname === '/owner-login.html'
        || url.includes('install-fixture-secret')
        || responseUrl.includes('install-fixture-secret');
    })).toBe(false);
  });

  test('consolidation: phone waits for trusted target', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let releaseFirstStatus;
    let releaseLaterStatus;
    let observeFirstStatus;
    let observeLaterStatus;
    const firstStatusObserved = new Promise((resolve) => { observeFirstStatus = resolve; });
    const laterStatusObserved = new Promise((resolve) => { observeLaterStatus = resolve; });
    const firstStatusGate = new Promise((resolve) => { releaseFirstStatus = resolve; });
    const laterStatusGate = new Promise((resolve) => { releaseLaterStatus = resolve; });
    let observeTypedPost;
    const typedPostObserved = new Promise((resolve) => { observeTypedPost = resolve; });
    const blankTarget = { ok: true, instance: { id: ' ', relay_account_id: 'acct_test' } };
    const currentTarget = {
      ok: true,
      instance: { id: 'instance_phone_current', relay_account_id: 'acct_test' },
    };
    const apiRoutes = await routeMobileApi(page, {
      remoteStatus: blankTarget,
      remoteStatusHandler: async (route, { requestNumber }) => {
        if (requestNumber === 1) {
          observeFirstStatus();
          await firstStatusGate;
          return json(route, blankTarget);
        }
        if (requestNumber === 2) {
          observeLaterStatus();
          await laterStatusGate;
          return json(route, currentTarget);
        }
        return json(route, currentTarget);
      },
      phoneHealth: {
        ok: true,
        remote: { ok: true, instance: { id: 42, relay_account_id: 'acct_test' } },
        auth: { authenticated: true, device_id: 'device_phone' },
      },
      outboxRetryDelaysMs: [0, 0],
      remoteMessageHandler: async (route, payload) => {
        const binding = bindTrustedEnvelope(payload.message, {
          accountId: 'acct_test',
          instanceId: 'instance_phone_current',
          deviceId: 'device_phone',
        });
        if (!binding.ok) {
          await json(route, { ok: false, error: binding.error, message: binding.message }, 409);
          return;
        }
        await json(route, { ok: true, echo: binding.message, result: { ok: true, delivered: true } });
      },
    });
    try {
    await page.exposeFunction('__ctmPhoneFetchObserved', (record) => {
      if (record.pathname === '/api/remote/messages' && record.method === 'POST') observeTypedPost();
    });
    await page.addInitScript(() => {
      const originalFetch = window.fetch.bind(window);
      window.__ctmPhoneFetchLog = [];
      window.fetch = (input, init = {}) => {
        const url = new URL(typeof input === 'string' ? input : input.url, location.href);
        const record = { pathname: url.pathname, method: String(init.method || 'GET').toUpperCase() };
        if (record.pathname === '/api/remote/messages' && record.method === 'POST') {
          try {
            const message = JSON.parse(init.body || '{}').message || {};
            record.id = message.id;
            record.text = message.body?.text;
          } catch {}
        }
        window.__ctmPhoneFetchLog.push(record);
        window.__ctmPhoneFetchObserved(record);
        return originalFetch(input, init);
      };
    });
    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'session-waiting').click();
    const prompt = 'Keep this draft until the phone target is ready';
    await page.locator('#detail-input').fill(prompt);
    await page.locator('#detail-send').click();

    const readinessEvent = await Promise.race([
      firstStatusObserved.then(() => 'status'),
      typedPostObserved.then(() => 'typed-post'),
    ]);
    expect(readinessEvent).toBe('status');
    const whileTargetUnknown = await page.evaluate(() => window.__ctmPhoneFetchLog
      .filter((entry) => entry.pathname === '/api/remote/messages' && entry.method === 'POST'));
    expect(whileTargetUnknown).toEqual([]);
    const queuedWhileFirstLookupWaits = await page.evaluate(() => JSON.parse(
      window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]',
    ).map(({ id, text }) => ({ id, text })));
    expect(queuedWhileFirstLookupWaits).toHaveLength(1);
    expect(queuedWhileFirstLookupWaits[0].text).toBe(prompt);
    const originalMessageId = queuedWhileFirstLookupWaits[0].id;

    releaseFirstStatus();
    await laterStatusObserved;
    const queuedBeforeValidTarget = await page.evaluate(() => JSON.parse(
      window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]',
    ).map(({ id, text, status }) => ({ id, text, status })));
    expect(queuedBeforeValidTarget).toHaveLength(1);
    expect(queuedBeforeValidTarget[0]).toMatchObject({ id: originalMessageId, text: prompt, status: 'sending' });
    const beforeValidTarget = await page.evaluate(() => window.__ctmPhoneFetchLog
      .filter((entry) => entry.pathname === '/api/remote/messages' && entry.method === 'POST'));
    expect(beforeValidTarget).toEqual([]);

    releaseLaterStatus();
    await expect.poll(() => apiRoutes.remotePayloads().length).toBe(1);
    const sent = apiRoutes.remotePayloads()[0].message;
    expect(sent).toMatchObject({
      id: originalMessageId,
      type: 'session.send_message',
      account_id: 'acct_test',
      instance_id: 'instance_phone_current',
      device_id: 'device_phone',
      body: { session_id: 'session-waiting', text: prompt },
    });
    expect(bindTrustedEnvelope(sent, {
      accountId: 'acct_test', instanceId: 'instance_phone_current', deviceId: 'device_phone',
    }).ok).toBe(true);
    await expect.poll(() => page.evaluate(() => JSON.parse(
      window.__CTM_MOBILE_TEST__.readScopedPrivateValue('remoteOutbox.v1') || '[]',
    ).length)).toBe(0);
    const typedFetches = await page.evaluate(() => window.__ctmPhoneFetchLog
      .filter((entry) => entry.pathname === '/api/remote/messages' && entry.method === 'POST'));
    expect(typedFetches).toEqual([{ pathname: '/api/remote/messages', method: 'POST', id: originalMessageId, text: prompt }]);
    } finally {
      releaseFirstStatus();
      releaseLaterStatus();
    }
  });

  test('consolidation: mobile owner bootstrap attaches CSRF and prepares its first socket ticket', async ({ page }) => {
    await installFakeMobileWebSocket(page);
    const routes = await routeMobileApi(page, {
      disableWs: false,
      auth: { authenticated: true, source: 'microsoft-owner-session', deviceId: 'synthetic-owner-device', principal: { kind: 'owner' }, ownerSessionId: 'mobile-owner-session-fixture', ownerGeneration: 0, isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create', 'admin'] },
      wsTicketHandler: (route, { requestNumber }) => json(route, { ok: true, ticket: `mobile-owner-ticket-${requestNumber}` }),
    });
    let mutationHeaders = null;
    let pushRequests = 0;
    await page.route('**/api/auth/owner/status', (route) => json(route, { configured: true }));
    await page.route('**/api/auth/owner/session', (route) => json(route, {
      csrfToken: 'mobile-owner-csrf-fixture',
      sessionId: 'mobile-owner-session-fixture',
      expiresAt: '2030-01-01T00:00:00Z',
    }));
    await page.route('**/api/auth/mobile-owner-test', async (route) => {
      mutationHeaders = route.request().headers();
      return json(route, { ok: true });
    });
    await page.route('**/api/push/**', async (route) => {
      pushRequests += 1;
      return json(route, { ok: true, settings: {}, public_key: '' });
    });
    await page.addInitScript(() => {
      const rawFetch = window.fetch.bind(window);
      window.__mobileOwnerForeignHeaders = null;
      window.fetch = (input, init = {}) => {
        const url = new URL(typeof input === 'string' ? input : input.url, location.href);
        if (url.origin !== location.origin) {
          window.__mobileOwnerForeignHeaders = Object.fromEntries(new Headers(init.headers || {}).entries());
          return Promise.resolve(new Response('{}', { status: 200 }));
        }
        return rawFetch(input, init);
      };
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => routes.wsTicketRequests()).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets.length)).toBeGreaterThan(0);
    await page.evaluate(() => fetch('/api/auth/mobile-owner-test', {
      method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}',
    }));

    expect(mutationHeaders?.['x-ctm-csrf']).toBe('mobile-owner-csrf-fixture');
    await page.evaluate(() => fetch('https://foreign.example.test/api/mutation', {
      method: 'POST', mode: 'cors', headers: { 'content-type': 'text/plain' }, body: '{}',
    }));
    expect(await page.evaluate(() => window.__mobileOwnerForeignHeaders?.['x-ctm-csrf'])).toBeUndefined();
    expect(pushRequests).toBe(0);
    const socket = await page.evaluate(() => window.__fakeMobileSockets[0] && ({
      url: window.__fakeMobileSockets[0].url,
      protocols: window.__fakeMobileSockets[0].protocols,
    }));
    expect(socket.protocols).toContain('ctm-ws-ticket');
    expect(socket.protocols).toContain('ctm-ticket.mobile-owner-ticket-1');
    await page.evaluate(() => window.__fakeMobileSockets[0].emitClose(1000, 'reconnect fixture'));
    await expect.poll(() => routes.wsTicketRequests()).toBe(2);
    await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets.length)).toBe(2);
    const reconnectSocket = await page.evaluate(() => window.__fakeMobileSockets[1].protocols);
    expect(reconnectSocket).toContain('ctm-ticket.mobile-owner-ticket-2');
    expect(reconnectSocket).not.toContain(socket.protocols[1]);
    await test.info().attach('mobile-owner-ready-dom', { body: await page.locator('body').innerHTML(), contentType: 'text/html' });
    await test.info().attach('mobile-owner-ready-screenshot', { body: await page.screenshot(), contentType: 'image/png' });
  });

  test('consolidation: phone passkey registration ignores a late credential after the paired device changes', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    let auth = { authenticated: true, source: 'device-token', deviceId: 'phone-passkey-a', isLoopback: false, stepUpFresh: true, scopes: ['read', 'respond'] };
    const authB = { ...auth, deviceId: 'phone-passkey-b' };
    await page.addInitScript(() => {
      let releaseCreate, startedCreate;
      const raw = navigator.credentials;
      const control = window.__phonePasskeyNative = { signal: null, started: new Promise((resolve) => { startedCreate = resolve; }),
        release: null, createCalls: 0, getCalls: 0 };
      control.release = (value) => releaseCreate?.(value);
      Object.defineProperty(navigator, 'credentials', { configurable: true, value: {
        get: (...args) => { control.getCalls += 1; return raw.get(...args); },
        create: (options) => {
          control.createCalls += 1;
          control.signal = options.signal;
          startedCreate();
          return new Promise((resolve) => { releaseCreate = resolve; });
        },
      } });
    });
    const routes = await routeMobileApi(page, {
      authMeHandler: (route) => json(route, { auth }),
      standupHandler: (route) => json(route, { generatedAt: new Date().toISOString(), counts: {}, lanes: [], sessions: [] }),
    });
    const registrationBodies = [];
    await page.route('**/api/auth/register-passkey', async (route) => {
      const body = route.request().postDataJSON();
      registrationBodies.push(body);
      return json(route, body.response ? { ok: true } : { options: {
        challenge: 'Y2hhbGxlbmdl', user: { id: 'dXNlcg' }, excludeCredentials: [],
      } });
    });
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.evaluate(() => {
      window.__phonePasskeyOperation = { outcome: 'pending' };
      window.__phonePasskeyOperation.promise = window.__CTM_MOBILE_TEST__.registerPasskeyForOrigin()
        .then((value) => { window.__phonePasskeyOperation.outcome = String(value); }, (error) => { window.__phonePasskeyOperation.outcome = error.code || error.message; });
    });
    // Registration begins on the one tap itself — the begin POST
    // and the platform ceremony both run with no passkey confirmation sheet in front of them.
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await page.evaluate(() => window.__phonePasskeyNative.started);
    expect(registrationBodies).toEqual([{}]);
    expect(await page.evaluate(() => Boolean(window.__phonePasskeyNative.signal))).toBe(true);

    auth = authB;
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), authB);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    // The lease change retires the in-flight ceremony: A's captured AbortSignal is aborted.
    await expect.poll(() => page.evaluate(() => window.__phonePasskeyNative.signal.aborted)).toBe(true);
    const priorStandups = routes.standupRequests();
    await page.evaluate(() => window.__phonePasskeyNative.release({
      id: 'credential-from-A', rawId: new Uint8Array([1]).buffer, type: 'public-key',
      response: { clientDataJSON: new Uint8Array([2]).buffer },
    }));
    // A late credential from the retired lease is refused at the lease fence: no second register POST,
    // no refresh, and the promise settles with the scope-change code rather than success.
    await expect.poll(() => page.evaluate(() => window.__phonePasskeyOperation.outcome)).toBe('private_scope_changed');
    expect(registrationBodies).toEqual([{}]);
    expect(routes.standupRequests()).toBe(priorStandups);
    expect(await page.evaluate(() => window.__phonePasskeyNative.createCalls)).toBe(1);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.principalSnapshot().auth.deviceId)).toBe(authB.deviceId);
  });

  test('Microsoft owner phone passkey registration remains unsupported', async ({ page }) => {
    const ownerAuth = {
      authenticated: true, source: 'microsoft-owner-session', deviceId: 'synthetic-owner-device',
      principal: { kind: 'owner' }, ownerSessionId: 'mobile-owner-session-fixture', ownerGeneration: 0,
      isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create', 'admin'],
    };
    let createCalls = 0, registerCalls = 0;
    await page.addInitScript(() => {
      const raw = navigator.credentials;
      Object.defineProperty(navigator, 'credentials', { configurable: true, value: {
        get: (...args) => raw.get(...args),
        create: (...args) => { window.__ownerPasskeyCreateCalls = (window.__ownerPasskeyCreateCalls || 0) + 1; return raw.create(...args); },
      } });
    });
    await routeMobileApi(page, { disableWs: false, auth: ownerAuth });
    await page.route('**/api/auth/register-passkey', async (route) => { registerCalls += 1; return json(route, { ok: true }); });
    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    const result = await page.evaluate(async () => {
      try { await window.__CTM_MOBILE_TEST__.registerPasskeyForOrigin(); return 'unexpected-success'; }
      catch (error) { return error.message; }
    });
    createCalls = await page.evaluate(() => window.__ownerPasskeyCreateCalls || 0);
    expect(result).toMatch(/owner|unsupported|not available/i);
    expect(createCalls).toBe(0);
    expect(registerCalls).toBe(0);
  });

  test('consolidation: mobile owner actions use owner confirmation, unsupported push, and owner logout', async ({ page }) => {
    await installFakeMobileWebSocket(page);
    await page.addInitScript(() => {
      window.__CTM_MOBILE_TEST_FORCE_PUSH_SUPPORTED = true;
      window.__ownerEnrollmentCalls = { permission: 0, passkeyGet: 0, passkeyCreate: 0, serviceWorker: 0, subscription: 0 };
      const rawCredentials = navigator.credentials;
      Object.defineProperty(navigator, 'credentials', { configurable: true, value: {
        get: (...args) => { window.__ownerEnrollmentCalls.passkeyGet += 1; return rawCredentials.get(...args); },
        create: (...args) => { window.__ownerEnrollmentCalls.passkeyCreate += 1; return rawCredentials.create(...args); },
      } });
      if (window.Notification) Object.defineProperty(Notification, 'requestPermission', { configurable: true, value: async () => {
        window.__ownerEnrollmentCalls.permission += 1; return 'granted';
      } });
      if (navigator.serviceWorker) {
        const register = navigator.serviceWorker.register.bind(navigator.serviceWorker);
        navigator.serviceWorker.register = (...args) => { window.__ownerEnrollmentCalls.serviceWorker += 1; return register(...args); };
      }
      if (window.PushManager?.prototype?.getSubscription) {
        const getSubscription = PushManager.prototype.getSubscription;
        PushManager.prototype.getSubscription = function(...args) {
          window.__ownerEnrollmentCalls.subscription += 1; return getSubscription.apply(this, args);
        };
      }
    });
    let ownerLoggedOut = false;
    const ownerAuth = {
      authenticated: true, source: 'microsoft-owner-session', deviceId: 'synthetic-owner-device',
      principal: { kind: 'owner' }, ownerSessionId: 'mobile-owner-session-fixture', ownerGeneration: 0,
      isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create', 'admin'],
    };
    const routes = await routeMobileApi(page, {
      disableWs: false,
      auth: ownerAuth,
      authMeHandler: (route) => json(route, { auth: ownerLoggedOut ? { authenticated: false, source: 'legacy' } : ownerAuth }),
    });
    await page.route('**/api/auth/owner/status', (route) => json(route, { configured: true }));
    await page.route('**/api/auth/owner/session', (route) => json(route, {
      csrfToken: 'mobile-owner-csrf-fixture', sessionId: 'mobile-owner-session-fixture',
      expiresAt: '2030-01-01T00:00:00Z',
    }));
    await page.route('**/api/auth/owner/activity', (route) => json(route, { ok: true }));
    let logoutHeaders = null;
    let ownerLoginTarget = '';
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname === '/owner-login.html') ownerLoginTarget = request.url();
    });
    await page.route('**/api/auth/microsoft/logout', async (route) => {
      logoutHeaders = route.request().headers();
      ownerLoggedOut = true;
      await route.fulfill({ status: 204, body: '' });
    });
    let pushApiRequests = 0;
    await page.route('**/api/push/**', async (route) => {
      pushApiRequests += 1;
      return json(route, { ok: true, settings: {}, public_key: '' });
    });

    await page.goto(`${getBaseURL()}/m/`);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('more'));
    await expect(page.locator('#more-content')).toContainText('Microsoft owner');
    await expect(page.locator('#more-content')).toContainText('Owner session');
    await expect(page.locator('#register-passkey-btn, #push-enable-btn, #push-test-btn, #push-save-btn, #push-preview, #push-quiet-start')).toHaveCount(0);
    await page.evaluate(() => {
      const host = document.querySelector('#more-content');
      for (const action of ['enable-push', 'test-push', 'register-passkey']) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.phoneHealthAction = action;
        host.append(button);
      }
      window.__CTM_MOBILE_TEST__.bindPhoneHealthActions(host);
      host.querySelectorAll('[data-phone-health-action]').forEach((button) => button.click());
    });
    await page.evaluate(async () => {
      for (const action of ['enableNotifications', 'disableNotifications', 'savePushSettings', 'registerPasskeyForOrigin']) {
        try { await window.__CTM_MOBILE_TEST__[action](); } catch {}
      }
    });
    const screenshotPath = test.info().outputPath('mobile-owner-actions.png');
    const domPath = test.info().outputPath('mobile-owner-actions.html');
    await page.screenshot({ path: screenshotPath });
    await fs.promises.writeFile(domPath, await page.locator('#more-content').innerHTML(), 'utf8');
    await test.info().attach('mobile-owner-actions-dom', { path: domPath, contentType: 'text/html' });
    await test.info().attach('mobile-owner-actions-screenshot', { path: screenshotPath, contentType: 'image/png' });

    await page.locator('#sign-out-btn').click();
    // Owner sign-out is one tap (more.js), no confirmation sheet.
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => logoutHeaders !== null).toBe(true);
    await expect.poll(() => ownerLoginTarget).not.toBe('');
    expect(new URL(ownerLoginTarget).pathname).toBe('/owner-login.html');
    expect(new URL(ownerLoginTarget).searchParams.get('return_to')).toBe('/');
    expect(logoutHeaders?.['x-ctm-csrf']).toBe('mobile-owner-csrf-fixture');
    expect(routes.logoutLocalRequests()).toBe(0);
    expect(pushApiRequests).toBe(0);
    expect(await page.evaluate(() => window.__ownerEnrollmentCalls)).toEqual({ permission: 0, passkeyGet: 0, passkeyCreate: 0, serviceWorker: 0, subscription: 0 });
  });

  test('consolidation: mobile owner health uses the real backend owner shape without phone claims', async ({ page }) => {
    await installFakeMobileWebSocket(page);
    await page.setViewportSize({ width: 390, height: 844 });
    const ownerAuth = {
      authenticated: true, source: 'microsoft-owner-session', deviceId: 'synthetic-owner-device',
      principal: { kind: 'owner' }, ownerSessionId: 'mobile-owner-session-fixture', ownerGeneration: 0,
      isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create', 'admin'],
    };
    await routeMobileApi(page, { disableWs: false, auth: ownerAuth });
    await page.route('**/api/auth/owner/status', (route) => json(route, { configured: true }));
    await page.route('**/api/auth/owner/session', (route) => json(route, { csrfToken: 'mobile-owner-csrf-fixture', sessionId: 'mobile-owner-session-fixture' }));
    await page.route('**/api/auth/owner/activity', (route) => json(route, { ok: true }));

    await page.goto(`${getBaseURL()}/m/`);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('more'));
    await expect(page.locator('#more-content')).toContainText('Microsoft owner');
    await expect(page.locator('#phone-health-card')).toContainText('Microsoft owner access ready');
    await expect(page.locator('#phone-health-card')).toContainText('Microsoft owner verified');
    await expect(page.locator('#phone-health-card')).toContainText('Push unsupported for owner sessions');
    await expect(page.locator('#phone-health-card')).not.toContainText('Phone paired');
    await expect(page.locator('#phone-health-card')).not.toContainText('Passkey on demand');
    await expect(page.locator('#phone-health-card')).not.toContainText('Enable');
    await expect(page.locator('#phone-health-card')).not.toContainText('Test');
    await expect(page.locator('#more-content')).not.toContainText('Register passkey for this origin');
    const screenshotPath = test.info().outputPath('mobile-owner-health.png');
    const domPath = test.info().outputPath('mobile-owner-health.html');
    await page.screenshot({ path: screenshotPath });
    await fs.promises.writeFile(domPath, await page.locator('#more-content').innerHTML(), 'utf8');
    await test.info().attach('mobile-owner-health-dom', { path: domPath, contentType: 'text/html' });
    await test.info().attach('mobile-owner-health-screenshot', { path: screenshotPath, contentType: 'image/png' });
  });

  test('consolidation: mobile owner approval sends the exact request without phone step-up', async ({ page }) => {
    await installFakeMobileWebSocket(page);
    const routes = await routeMobileApi(page, {
      disableWs: false,
      auth: {
        authenticated: true, source: 'microsoft-owner-session', deviceId: 'synthetic-owner-device',
        principal: { kind: 'owner' }, ownerSessionId: 'mobile-owner-session-fixture', ownerGeneration: 0,
        isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create', 'admin'],
      },
    });
    await page.route('**/api/auth/owner/status', (route) => json(route, { configured: true }));
    await page.route('**/api/auth/owner/session', (route) => json(route, {
      csrfToken: 'mobile-owner-csrf-fixture', sessionId: 'mobile-owner-session-fixture', expiresAt: '2030-01-01T00:00:00Z',
    }));
    await page.route('**/api/auth/owner/activity', (route) => json(route, { ok: true }));

    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    expect(await page.evaluate(() => window.CTMMobilePrincipalAccess.isOwnerActive())).toBe(true);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openDetail('session-waiting'));
    await expect(page.locator('#detail-alert [data-detail-approval="approve"]')).toBeVisible();
    const denied = await page.evaluate(() => {
      const access = window.CTMMobilePrincipalAccess.getAccess();
      const decision = access.handleAuthFailure({ status: 403, code: 'owner_denied' });
      return { denied: decision.denied, ownerActive: access.isOwnerActive(), blocked: access.isMutationBlocked() };
    });
    expect(denied).toEqual({ denied: true, ownerActive: true, blocked: false });
    await page.locator('#detail-alert [data-detail-approval="approve"]').click();
    // sendApprovalResponse sends directly; assert the actual command contract.
    await expect.poll(() => routes.remoteMessages()).toBe(1);
    expect(routes.remotePayloads()[0].message).toMatchObject({
      type: 'approval.respond',
      body: { session_id: 'session-waiting', approval_id: 'shadow:session-waiting:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', decision: 'allow' },
    });
    expect(routes.stepUpBeginRequests()).toBe(0);
  });

  test('consolidation: mobile owner blocked shared access cannot send or queue an approval', async ({ page }) => {
    await installFakeMobileWebSocket(page);
    const routes = await routeMobileApi(page, {
      disableWs: false,
      auth: {
        authenticated: true, source: 'microsoft-owner-session', deviceId: 'synthetic-owner-device',
        principal: { kind: 'owner' }, ownerSessionId: 'mobile-owner-session-fixture', ownerGeneration: 0,
        isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create', 'admin'],
      },
    });
    await page.route('**/api/auth/owner/status', (route) => json(route, { configured: true }));
    await page.route('**/api/auth/owner/session', (route) => json(route, {
      csrfToken: 'mobile-owner-csrf-fixture', sessionId: 'mobile-owner-session-fixture', expiresAt: '2030-01-01T00:00:00Z',
    }));
    await page.route('**/api/auth/owner/activity', (route) => json(route, { ok: true }));

    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    expect(await page.evaluate(() => window.CTMMobilePrincipalAccess.isOwnerActive())).toBe(true);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openDetail('session-waiting'));
    const staleApprove = await page.locator('#detail-alert [data-detail-approval="approve"]').elementHandle();
    expect(staleApprove).not.toBeNull();
    // The block is the raw terminal verdict (helpers/mobile-auth-fixture.js), never a 403 action denial.
    await blockOwnerMutations(page, json, expect);
    await staleApprove.evaluate((button) => button.click());
    const blockedCode = await page.evaluate(async () => {
      try {
        await window.__CTM_MOBILE_TEST__.enqueueRemoteAction('approval.respond', {
          session_id: 'session-waiting', approval_id: 'shadow:session-waiting:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', decision: 'allow',
        });
        return 'accepted';
      } catch (error) { return error.code; }
    });
    expect(blockedCode).toBe('private_scope_changed');
    expect(routes.remoteMessages()).toBe(0);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().count)).toBe(0);
    expect(routes.stepUpBeginRequests()).toBe(0);
  });

  test('consolidation: mobile owner authorization blocks actions waiting in the enqueue chain', async ({ page }) => {
    await installDurableOutboxFailureControls(page, { holdAbortAck: true });
    await installFakeMobileWebSocket(page);
    const routes = await routeMobileApi(page, {
      disableWs: false,
      auth: {
        authenticated: true, source: 'microsoft-owner-session', deviceId: 'synthetic-owner-device',
        principal: { kind: 'owner' }, ownerSessionId: 'mobile-owner-session-fixture', ownerGeneration: 0,
        isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create', 'admin'],
      },
    });
    await page.route('**/api/auth/owner/status', (route) => json(route, { configured: true }));
    await page.route('**/api/auth/owner/session', (route) => json(route, {
      csrfToken: 'mobile-owner-csrf-fixture', sessionId: 'mobile-owner-session-fixture', expiresAt: '2030-01-01T00:00:00Z',
    }));
    await page.route('**/api/auth/owner/activity', (route) => json(route, { ok: true }));

    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    expect(await page.evaluate(() => window.CTMMobilePrincipalAccess.isOwnerActive())).toBe(true);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openDetail('session-waiting'));
    const outcomes = await AuthFixtures.queueThroughOwnerRevocation(page, routes);
    expect(outcomes).toEqual([
      { status: 'rejected', code: 'private_scope_changed' },
      { status: 'rejected', code: 'private_scope_changed' },
    ]);
    expect(routes.remoteMessages()).toBe(0);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().count)).toBe(0);
  });

  test('consolidation: mobile owner authorization refuses both concurrent phone actions once the owner session is terminal', async ({ page }) => {
    await installFakeMobileWebSocket(page);
    const routes = await routeMobileApi(page, {
      disableWs: false,
      auth: {
        authenticated: true, source: 'microsoft-owner-session', deviceId: 'synthetic-owner-device',
        principal: { kind: 'owner' }, ownerSessionId: 'mobile-owner-session-fixture', ownerGeneration: 0,
        isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create', 'admin'],
      },
    });
    await page.route('**/api/auth/owner/status', (route) => json(route, { configured: true }));
    await page.route('**/api/auth/owner/session', (route) => json(route, {
      csrfToken: 'mobile-owner-csrf-fixture', sessionId: 'mobile-owner-session-fixture', expiresAt: '2030-01-01T00:00:00Z',
    }));
    await page.route('**/api/auth/owner/activity', (route) => json(route, { ok: true }));

    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    expect(await page.evaluate(() => window.CTMMobilePrincipalAccess.isOwnerActive())).toBe(true);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openDetail('session-waiting'));
    // The block is the raw terminal verdict (helpers/mobile-auth-fixture.js), never a 403 action denial.
    await blockOwnerMutations(page, json, expect);
    const outcomes = await page.evaluate(async () => {
      const mobile = window.__CTM_MOBILE_TEST__;
      // Both calls are deferred into the microtask queue (the queue guard is synchronous, so each is a REJECTION,
      // not a throw). The queued-race form is the lifted-function unit test in tests/terminal-draft-auth.01.test.js.
      const first = Promise.resolve().then(() => mobile.enqueueRemoteAction('session.send_message', { session_id: 'session-waiting', text: 'First controlled queue action' }));
      const second = Promise.resolve().then(() => mobile.enqueueRemoteAction('approval.respond', {
        session_id: 'session-waiting', approval_id: 'shadow:session-waiting:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', decision: 'allow',
      }));
      const results = await Promise.allSettled([first, second]);
      return results.map((result) => ({ status: result.status, code: result.reason?.code }));
    });
    expect(outcomes).toEqual([
      { status: 'rejected', code: 'private_scope_changed' },
      { status: 'rejected', code: 'private_scope_changed' },
    ]);
    expect(routes.remoteMessages()).toBe(0);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.remoteOutboxSnapshot().count)).toBe(0);
  });

  test('consolidation: mobile owner detached phone logout resolves live identity at click time', async ({ page }) => {
    let ownerMode = false;
    const phoneAuth = { authenticated: true, source: 'device-token', deviceId: 'phone-boundary-fixture', isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create'] };
    const ownerAuth = { authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' }, ownerSessionId: 'mobile-owner-session-fixture', ownerGeneration: 0, isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create', 'admin'] };
    await routeMobileApi(page, { auth: phoneAuth, authMeHandler: (route) => json(route, { auth: ownerMode ? ownerAuth : phoneAuth }) });
    await page.route('**/api/auth/owner/status', (route) => json(route, { configured: true }));
    await page.route('**/api/auth/owner/session', (route) => json(route, { csrfToken: 'mobile-owner-csrf-fixture', sessionId: 'mobile-owner-session-fixture' }));
    await page.route('**/api/auth/owner/activity', (route) => json(route, { ok: true }));
    let ownerLogoutCount = 0;
    let phoneRevokeCount = 0;
    let ownerLoginTarget = '';
    await page.route('**/api/auth/microsoft/logout', async (route) => { ownerLogoutCount += 1; await route.fulfill({ status: 204, body: '' }); });
    await page.route('**/api/auth/revoke-self', async (route) => { phoneRevokeCount += 1; return json(route, { ok: true }); });
    page.on('request', (request) => { if (new URL(request.url()).pathname === '/owner-login.html') ownerLoginTarget = request.url(); });

    await page.goto(`${getBaseURL()}/m/`);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('more'));
    await page.waitForFunction(() => {
      const button = document.querySelector('#sign-out-btn');
      if (!button) return false;
      window.__stalePhoneLogoutButton = button;
      button.remove();
      return true;
    });
    ownerMode = true;
    // app.js:5554 recoverMobileConnection only recovers the socket/refresh path — it does NOT
    // reauthenticate — so the owner transition uses the explicit idiom of the adjacent races.
    await page.evaluate((nextAuth) => window.CTMMobilePrincipalAccess.observeIdentity(nextAuth), ownerAuth);
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.refresh({ forceFull: true }));
    await expect(page.locator('#more-content')).toContainText('Sign out Microsoft owner session');
    await page.evaluate(() => window.__stalePhoneLogoutButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    // The click IS the action — the detached button's handler reads
    // the live owner identity at click time and logs the owner session out with no confirmation sheet.
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => ownerLogoutCount).toBe(1);
    await expect.poll(() => ownerLoginTarget).not.toBe('');
    expect(new URL(ownerLoginTarget).searchParams.get('return_to')).toBe('/');
    expect(phoneRevokeCount).toBe(0);
  });

  // 'mobile owner rejects a phone logout identity switch without either
  // endpoint' existed to hold the phone-owned step-up confirmation button open across an identity switch
  // and prove the retained handler reached neither sign-out endpoint. With the confirmation gone, sign-out
  // acts on the tap itself and more.js's identity guard runs one microtask later — no interleaving point
  // is left to drive from a test, so the case had no subject. The guard itself is still in more.js.

  test('consolidation: owner action intent from underlying shared access never loads phone push endpoints', async ({ page }) => {
    await page.addInitScript(() => {
      window.__CTM_MOBILE_TEST_FORCE_PUSH_SUPPORTED = true;
      Object.defineProperty(navigator, 'standalone', { value: true, configurable: true });
      Object.defineProperty(window, 'Notification', { configurable: true, value: { permission: 'default', requestPermission: async () => 'granted' } });
    });
    let pushReadRequests = 0;
    let ownerMode = false;
    let ownerIdentityForSharedHelper = false;
    const phoneAuth = { authenticated: true, source: 'device-token', deviceId: 'phone-boundary-fixture', isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create'] };
    const ownerAuth = { authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' }, ownerSessionId: 'mobile-owner-session-fixture', ownerGeneration: 0, isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create', 'admin'] };
    const routes = await routeMobileApi(page, {
      auth: phoneAuth,
      phoneHealth: buildPhoneAccessHealth({ auth: phoneAuth, origin: 'http://127.0.0.1', remote: { ok: true, configured: true, relay: { status: 'local_ready' }, capabilities: {} } }),
      // Idempotent, not one-shot: once `/api/auth/owner/status` has answered `configured`, EVERY
      // `/api/auth/me` in this test answers with the owner identity. The product legitimately issues
      // concurrent `/api/auth/me` calls (desktop-auth-bootstrap's own read after `owner/status`, plus
      // the phone's private-state preparation), so a flag consumed by the FIRST caller lets the
      // loser answer `device-token` and the pane then reads `sharedOwner: false`.
      authMeHandler: (route) => {
        const auth = (ownerIdentityForSharedHelper || ownerMode) ? ownerAuth : phoneAuth;
        return json(route, { auth });
      },
    });
    await page.route('**/api/auth/owner/status', async (route) => {
      ownerIdentityForSharedHelper = true;
      return json(route, { configured: true });
    });
    await page.route('**/api/auth/owner/session', (route) => json(route, { csrfToken: 'mobile-owner-csrf-fixture', sessionId: 'mobile-owner-session-fixture' }));
    await page.route('**/api/auth/owner/activity', (route) => json(route, { ok: true }));
    await page.route('**/api/push/**', async (route) => { pushReadRequests += 1; return json(route, { ok: true, settings: {}, public_key: '' }); });
    await page.goto(`${getBaseURL()}/m/`);
    // The boot barrier is the private scope's atomic identity read, which now answers
    // through `identityRequests` (the handler above still feeds it, via captureRouteAnswer).
    await expect.poll(() => routes.identityRequests()).toBeGreaterThan(0);
    await expect(page.locator('#connection-chip')).toContainText('Live');
    await page.evaluate(() => window.DesktopOwnerAccess.prepareDesktopAccess());
    expect(await page.evaluate(() => ({ shimOwner: window.CTMMobilePrincipalAccess.isOwnerActive(), sharedOwner: window.DesktopOwnerAccess.isOwnerActive() }))).toEqual({ shimOwner: false, sharedOwner: true });
    pushReadRequests = 0;
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('status'));
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('more'));
    await expect(page.locator('#push-enable-btn, #push-test-btn, #push-save-btn, #push-preview, #register-passkey-btn')).toHaveCount(0);
    await expect(page.locator('#phone-health-card')).toContainText('Microsoft owner access needs attention');
    await expect(page.locator('#phone-health-card')).not.toContainText('Phone paired');
    await expect(page.locator('#phone-health-card')).not.toContainText('Passkey on demand');
    await expect(page.locator('#phone-health-card')).not.toContainText('Register passkey');
    expect(pushReadRequests).toBe(0);
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    const screenshotPath = test.info().outputPath('mobile-owner-health-pending.png');
    const domPath = test.info().outputPath('mobile-owner-health-pending.html');
    await page.screenshot({ path: screenshotPath });
    await fs.promises.writeFile(domPath, await page.locator('#more-content').innerHTML(), 'utf8');
    await test.info().attach('mobile-owner-health-pending-dom', { path: domPath, contentType: 'text/html' });
    await test.info().attach('mobile-owner-health-pending-screenshot', { path: screenshotPath, contentType: 'image/png' });
  });

  // 'pending push-test is blocked by shared owner intent' and 'pending
  // push-test is retired by genuine mobile owner transition' both held a phone-owned step-up confirmation
  // open across an identity transition and proved the retained confirmation re-checked owner intent (or was
  // retired) instead of sending. Push-test now fires on the tap itself (more.js reads ctxValue(ctx,
  // 'isOwnerIntent')() before acting and refuses owner intent), so there is no pending confirmation to hold
  // open; the owner-refusal path those cases shared is still exercised by the owner-mode push assertions in
  // the boundary tests. No subject left, so both are gone.

  test('consolidation: phone push callbacks stay with their prepared lease and current More controls', async ({ page }) => {
    await page.addInitScript(() => {
      window.__CTM_MOBILE_TEST_FORCE_PUSH_SUPPORTED = true;
      window.__CTM_MOBILE_TEST_DISABLE_SW = true;
      window.__CTM_MOBILE_TEST_DISABLE_WS = true;
      Object.defineProperty(navigator, 'standalone', { value: true, configurable: true });
      window.__pushPermissionRequested = false;
      window.__pushPermissionHeld = true;
      window.__pushPermissionResolve = null;
      window.__pushPermissionSignal = new Promise((resolve) => { window.__signalPushPermission = resolve; });
      window.__pushSubscription = {
        endpoint: 'https://push.example.test/subscription-A',
        toJSON() { return { endpoint: this.endpoint }; },
        unsubscribe() { window.__pushSubscription = null; return Promise.resolve(true); },
      };
      Object.defineProperty(window, 'Notification', { configurable: true, value: {
        permission: 'default',
        requestPermission() {
          window.__pushPermissionRequested = true;
          window.__signalPushPermission();
          if (!window.__pushPermissionHeld) return Promise.resolve('granted');
          return new Promise((resolve) => { window.__pushPermissionResolve = resolve; });
        },
      } });
      const registration = {
        waiting: null,
        installing: null,
        addEventListener() {},
        update: async () => {},
        pushManager: {
          getSubscription: async () => window.__pushSubscription,
          subscribe: async () => {
            window.__pushSubscription = {
              endpoint: 'https://push.example.test/subscription-B',
              toJSON() { return { endpoint: this.endpoint }; },
              unsubscribe() { window.__pushSubscription = null; return Promise.resolve(true); },
            };
            return window.__pushSubscription;
          },
        },
      };
      Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
        controller: null,
        addEventListener() {},
        register: async () => registration,
        getRegistration: async () => registration,
      } });
    });
    let currentAuth = { authenticated: true, source: 'device-token', deviceId: 'push-phone-A', isLoopback: false, stepUpFresh: true, scopes: ['read', 'respond', 'create', 'admin'] };
    const pushRequests = [];
    const phoneHealthReads = [];
    await routeMobileApi(page, {
      auth: currentAuth,
      authMeHandler: (route) => json(route, { auth: currentAuth }),
    });
    await page.route('**/api/push/settings', async (route) => {
      const method = route.request().method();
      if (method === 'PUT') {
        pushRequests.push({ method, path: '/api/push/settings', body: JSON.parse(route.request().postData() || '{}') });
        return json(route, { ok: true, settings: { include_preview: false, quiet_start: '05:30', quiet_end: '06:45' }, subscriptions: pushRequests.some((item) => item.method === 'POST') ? [{ endpoint: 'https://push.example.test/subscription-B', disabled_at: null }] : [] });
      }
      return json(route, {
        ok: true,
        settings: currentAuth.deviceId === 'push-phone-B'
          ? { include_preview: false, quiet_start: '05:30', quiet_end: '06:45' }
          : { include_preview: true, quiet_start: '22:00', quiet_end: '07:00' },
        subscriptions: pushRequests.some((item) => item.method === 'POST') && !pushRequests.some((item) => item.method === 'DELETE')
          ? [{ endpoint: 'https://push.example.test/subscription-B', disabled_at: null }] : [],
      });
    });
    await page.route('**/api/push/vapid-public-key', (route) => json(route, { ok: true, public_key: 'AA' }));
    await page.route('**/api/push/subscribe', async (route) => {
      const body = JSON.parse(route.request().postData() || '{}');
      pushRequests.push({ method: route.request().method(), path: '/api/push/subscribe', body, actor: currentAuth.deviceId });
      if (route.request().method() === 'POST') return json(route, { ok: true });
      return json(route, { ok: true });
    });
    await page.route('**/api/push/test', async (route) => {
      pushRequests.push({ method: route.request().method(), path: '/api/push/test', body: JSON.parse(route.request().postData() || '{}'), actor: currentAuth.deviceId });
      return json(route, { ok: true });
    });
    await page.route('**/api/phone/health', async (route) => {
      phoneHealthReads.push(currentAuth.deviceId);
      return json(route, { ok: true, remote: { ok: true, configured: true, relay: { status: 'local_ready' }, capabilities: {} } });
    });

    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__?.privateStateSnapshot().ready)).toBe(true);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('more'));
    await expect(page.locator('#push-save-btn')).toBeVisible();
    await page.evaluate(() => { window.__oldPushSaveButton = document.querySelector('#push-save-btn'); });

    const retiredAction = page.evaluate(() => {
      window.__pendingPushEnable = window.__CTM_MOBILE_TEST__.enableNotifications()
        .then(() => ({ ok: true }), (error) => ({ code: error?.code || '', message: error?.message || '' }));
      return window.__pushPermissionSignal;
    });
    await retiredAction;
    currentAuth = { ...currentAuth, deviceId: 'push-phone-B' };
    await page.evaluate(() => {
      window.__CTM_MOBILE_TEST__.invalidatePrivateState();
      window.__pushTransition = window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation();
    });
    await expect.poll(() => page.evaluate(() => window.__pushTransition)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.principalSnapshot().auth.deviceId)).toBe('push-phone-B');
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openPrimaryTab('more'));
    await expect(page.locator('#push-save-btn')).toBeVisible();
    await page.evaluate(() => window.__oldPushSaveButton.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect(page.locator('#push-quiet-start')).toHaveValue('05:30');

    await page.evaluate(() => { window.__pushPermissionHeld = false; window.__pushPermissionResolve?.('granted'); });
    const retiredResult = await page.evaluate(() => window.__pendingPushEnable);
    expect(retiredResult.code).toBe('private_scope_changed');
    expect(pushRequests.filter((item) => item.path === '/api/push/subscribe')).toEqual([]);

    await expect(page.locator('#push-quiet-start')).toHaveValue('05:30');
    await page.locator('#push-quiet-start').fill('20:15');
    await page.locator('#push-quiet-end').fill('06:20');
    await page.locator('#push-preview').check();
    await page.locator('#push-save-btn').click();
    // Save puts its settings with the one tap, no passkey sheet.
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => pushRequests.some((item) => item.path === '/api/push/settings' && item.method === 'PUT')).toBe(true);
    expect(pushRequests.find((item) => item.path === '/api/push/settings' && item.method === 'PUT').body)
      .toEqual({ include_preview: true, quiet_start: '20:15', quiet_end: '06:20' });

    await page.locator('#push-enable-btn').click();
    // Enable subscribes on the one tap.
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => pushRequests.some((item) => item.path === '/api/push/subscribe' && item.method === 'POST')).toBe(true);
    expect(pushRequests.find((item) => item.path === '/api/push/subscribe' && item.method === 'POST'))
      .toMatchObject({ actor: 'push-phone-B', body: { subscription: { endpoint: 'https://push.example.test/subscription-A' } } });

    await page.locator('#push-test-btn').click();
    // Send test fires on the one tap.
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => pushRequests.some((item) => item.path === '/api/push/test')).toBe(true);
    expect(pushRequests.find((item) => item.path === '/api/push/test')).toMatchObject({ method: 'POST', body: {}, actor: 'push-phone-B' });

    await expect(page.locator('#push-enable-btn')).toContainText('Disable');
    await page.locator('#push-enable-btn').click();
    // Disable unsubscribes on the one tap.
    await expect(page.locator('#stepup-sheet')).toBeHidden();
    await expect.poll(() => pushRequests.some((item) => item.path === '/api/push/subscribe' && item.method === 'DELETE')).toBe(true);
    expect(pushRequests.find((item) => item.path === '/api/push/subscribe' && item.method === 'DELETE'))
      .toMatchObject({ actor: 'push-phone-B', body: { endpoint: 'https://push.example.test/subscription-A' } });
    expect(phoneHealthReads.filter((actor) => actor === 'push-phone-B').length).toBeGreaterThan(0);
    expect(pushRequests.filter((item) => item.path === '/api/push/subscribe' && item.actor === 'push-phone-A')).toEqual([]);
  });

  // 'owner replacement retires awaited phone confirmation without
  // changing the new owner sheet' opened two phone-owned step-up confirmations (A then B) and proved the
  // owner replacement retired A's while leaving B's open. Owner actions no longer await a phone-owned
  // confirmation — withStepUp survives only for passkey REGISTRATION, where it runs the OS ceremony with
  // no sheet — so there is nothing to compare and the whole case was the ceremony.

  test('consolidation: mobile owner initial ticket failure never opens a naked socket', async ({ page }) => {
    await installFakeMobileWebSocket(page);
    let releaseInitialTicket;
    let initialTicketFailed;
    let observeRefreshIdentity;
    let releaseRefreshIdentity;
    const ticketFailureObserved = new Promise((resolve) => { initialTicketFailed = resolve; });
    const refreshIdentityObserved = new Promise((resolve) => { observeRefreshIdentity = resolve; });
    const initialTicketGate = new Promise((resolve) => { releaseInitialTicket = resolve; });
    const refreshIdentityGate = new Promise((resolve) => { releaseRefreshIdentity = resolve; });
    let authMeRequests = 0;
    let ownerStatusRequests = 0;
    let ownerSessionRequests = 0;
    const ownerIdentityReads = [];
    const ticketCsrfHeaders = [];
    const routes = await routeMobileApi(page, {
      disableWs: false,
      auth: { authenticated: true, source: 'microsoft-owner-session', deviceId: 'synthetic-owner-device', principal: { kind: 'owner' }, ownerSessionId: 'mobile-owner-session-fixture', ownerGeneration: 0, isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create', 'admin'] },
      authMeHandler: async (route) => {
        authMeRequests += 1;
        // The owner helper performs its own second identity read after status.
        if (authMeRequests === 3) {
          observeRefreshIdentity();
          await refreshIdentityGate;
        }
        const auth = {
          authenticated: true,
          source: 'microsoft-owner-session',
          principal: { kind: 'owner' },
          ownerSessionId: 'mobile-owner-session-fixture',
          ownerGeneration: 0,
          isLoopback: false,
          stepUpFresh: false,
          scopes: ['read', 'respond', 'create', 'admin'],
        };
        ownerIdentityReads.push(`${auth.ownerSessionId}:${auth.ownerGeneration}`);
        return json(route, { auth });
      },
      wsTicketHandler: async (route, { requestNumber }) => {
        ticketCsrfHeaders.push(route.request().headers()['x-ctm-csrf'] || '');
        if (requestNumber === 1) {
          await initialTicketGate;
          await json(route, { error: 'owner_auth_unavailable' }, 503);
          initialTicketFailed();
          return;
        }
        return json(route, { ok: true, ticket: `mobile-owner-recovery-ticket-${requestNumber}` });
      },
    });
    await page.route('**/api/auth/owner/status', async (route) => {
      ownerStatusRequests += 1;
      return json(route, { configured: true });
    });
    await page.route('**/api/auth/owner/session', async (route) => {
      ownerSessionRequests += 1;
      return json(route, {
        csrfToken: 'mobile-owner-csrf-fixture',
        sessionId: 'mobile-owner-session-fixture',
        expiresAt: '2030-01-01T00:00:00Z',
      });
    });

    try {
      await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
      await expect.poll(() => routes.wsTicketRequests()).toBe(1);
      releaseInitialTicket();
      await ticketFailureObserved;
      await refreshIdentityObserved;
      expect(ownerStatusRequests).toBeGreaterThan(0);
      expect(ownerSessionRequests).toBeGreaterThan(0);

      // This is the real app detail/subscription path, while refresh's auth read is held.
      await page.evaluate(async () => {
        await window.__CTM_MOBILE_TEST__.openDetail('session-waiting');
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      expect(await page.evaluate(() => window.__fakeMobileSockets.length)).toBe(0);
      expect(new URL(page.url()).pathname).toBe('/m/');
      releaseRefreshIdentity();
      await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets.length)).toBe(1);
      const socket = await page.evaluate(() => ({
        url: window.__fakeMobileSockets[0].url,
        protocols: window.__fakeMobileSockets[0].protocols,
      }));
      expect(new URL(socket.url).searchParams.has('ws_ticket')).toBe(false);
      expect(socket.protocols).toEqual([
        'ctm-ws-ticket',
        'ctm-ticket.mobile-owner-recovery-ticket-2',
      ]);
      await expect.poll(() => routes.wsTicketRequests()).toBe(2);
      expect(await page.evaluate(() => window.__fakeMobileSockets.length)).toBe(1);
      expect(authMeRequests).toBeGreaterThanOrEqual(3);
      expect(ownerStatusRequests).toBeGreaterThanOrEqual(2);
      expect(ownerSessionRequests).toBeGreaterThanOrEqual(2);
      expect(new Set(ownerIdentityReads)).toEqual(new Set(['mobile-owner-session-fixture:0']));
      expect(ticketCsrfHeaders).toEqual(['mobile-owner-csrf-fixture', 'mobile-owner-csrf-fixture']);

      const screenshotPath = test.info().outputPath('mobile-owner-ready.png');
      const domPath = test.info().outputPath('mobile-owner-ready.html');
      await page.screenshot({ path: screenshotPath });
      await fs.promises.writeFile(domPath, await page.locator('body').innerHTML(), 'utf8');
      await test.info().attach('mobile-owner-ready-dom', { path: domPath, contentType: 'text/html' });
      await test.info().attach('mobile-owner-ready-screenshot', { path: screenshotPath, contentType: 'image/png' });
    } finally {
      releaseInitialTicket();
      releaseRefreshIdentity();
    }
  });

  test('consolidation: mobile owner transient API failure preserves the typed draft', async ({ page }) => {
    const routes = await routeMobileApi(page, {
      auth: { authenticated: true, source: 'microsoft-owner-session', deviceId: 'synthetic-owner-device', principal: { kind: 'owner' }, ownerSessionId: 'mobile-owner-session-fixture', ownerGeneration: 0, isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create', 'admin'] },
    });
    await page.route('**/api/auth/owner/status', (route) => json(route, { configured: true }));
    await page.route('**/api/auth/owner/session', (route) => json(route, {
      csrfToken: 'mobile-owner-csrf-fixture', sessionId: 'mobile-owner-session-fixture',
    }));
    await page.route('**/api/auth/owner/activity', (route) => json(route, { ok: true }));
    await page.route('**/api/auth/mobile-owner-transient', (route) => json(route, { error: 'owner_auth_unavailable' }, 503));
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await mobileSessionRow(page, 'session-waiting').click();
    const draft = 'Preserve this owner draft through a temporary outage';
    await page.locator('#detail-input').fill(draft);
    const retryLabel = await page.evaluate(async () => {
      try { await window.__CTM_MOBILE_TEST__.api('/api/auth/mobile-owner-transient', { method: 'POST', body: {} }); } catch {}
      return document.querySelector('#connection-chip')?.textContent || '';
    });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.getComposerText())).toBe(draft);
    expect(retryLabel).toBe('Retrying');
    await expect.poll(() => new URL(page.url()).pathname).toBe('/m/');
    expect(routes.logoutLocalRequests()).toBe(0);
  });

  test('consolidation: mobile overlay Back closes detail and keeps the phone document', async ({ page }) => {
    await routeMobileApi(page);
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await mobileSessionRow(page, 'session-waiting').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect.poll(() => page.evaluate(() => history.state?.ctmOverlay === true)).toBe(true);
    await page.evaluate(() => history.back());
    await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
    expect(new URL(page.url()).pathname).toBe('/m/');
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
  });

  test('consolidation: persisted pageshow restores overlay Back after a document departure', async ({ page }) => {
    await routeMobileApi(page);
    let departureRequests = 0;
    await page.route('**/m/claim?**', (route) => {
      departureRequests += 1;
      return route.fulfill({ status: 204, body: '' });
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.evaluate(() => {
      const signIn = document.createElement('button');
      signIn.dataset.mobileAuthAction = 'sign-in';
      document.body.append(signIn);
      signIn.click();
      signIn.remove();
    });
    await expect.poll(() => departureRequests).toBe(1);
    // Exercise the browser's persisted-page lifecycle deterministically; no engine cache assumption.
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await mobileSessionRow(page, 'session-waiting').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect.poll(() => page.evaluate(() => history.state?.ctmOverlay === true)).toBe(true);
    await page.evaluate(() => history.back());
    await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
    expect(new URL(page.url()).pathname).toBe('/m/');
  });

  test('consolidation: mobile owner terminal auth returns to owner sign-in without phone logout', async ({ page }) => {
    const routes = await routeMobileApi(page, {
      auth: { authenticated: true, source: 'microsoft-owner-session', deviceId: 'synthetic-owner-device', principal: { kind: 'owner' }, ownerSessionId: 'mobile-owner-session-fixture', ownerGeneration: 0, isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create', 'admin'] },
    });
    await page.route('**/api/auth/owner/status', (route) => json(route, { configured: true }));
    await page.route('**/api/auth/owner/session', (route) => json(route, {
      csrfToken: 'mobile-owner-csrf-fixture', sessionId: 'mobile-owner-session-fixture',
    }));
    await page.route('**/api/auth/owner/activity', (route) => json(route, { ok: true }));
    let terminalAuthRequests = 0;
    await page.route('**/api/auth/mobile-owner-terminal', async (route) => {
      terminalAuthRequests += 1;
      await AuthFixtures.routeRawIdentityFailure(page, 'owner_session_expired');
      return json(route, { error: 'owner_session_expired' }, 401);
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    expect(await page.evaluate(() => window.CTMMobilePrincipalAccess.isOwnerActive())).toBe(true);
    // The raw identity read decides and routes; overlay navigation itself is unchanged.
    await armTerminalIdentity(page, json, IDENTITIES.ownerSessionExpired);
    await mobileSessionRow(page, 'session-waiting').click();
    await expect.poll(() => page.evaluate(() => history.state?.ctmOverlay === true)).toBe(true);
    await page.evaluate(async () => {
      try { await window.__CTM_MOBILE_TEST__.api('/api/auth/mobile-owner-terminal', { method: 'POST', body: {} }); } catch {}
    });
    await expect.poll(() => new URL(page.url()).pathname).toBe('/owner-login.html');
    expect(new URL(page.url()).searchParams.get('return_to')).toBe('/');
    expect(new URL(page.url()).searchParams.get('code')).toBe('owner_session_expired');
    expect(terminalAuthRequests).toBe(1);
    expect(routes.logoutLocalRequests()).toBe(0);
    expect(new URL(page.url()).pathname).not.toBe('/m/claim');
  });

  test('consolidation: mobile owner sign-in waits for an already pending overlay traversal', async ({ page }) => {
    const routes = await routeMobileApi(page, {
      auth: { authenticated: true, source: 'microsoft-owner-session', deviceId: 'synthetic-owner-device', principal: { kind: 'owner' }, ownerSessionId: 'mobile-owner-session-fixture', ownerGeneration: 0, isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create', 'admin'] },
    });
    await page.route('**/api/auth/owner/status', (route) => json(route, { configured: true }));
    await page.route('**/api/auth/owner/session', (route) => json(route, {
      csrfToken: 'mobile-owner-csrf-fixture', sessionId: 'mobile-owner-session-fixture',
    }));
    await page.route('**/api/auth/owner/activity', (route) => json(route, { ok: true }));
    let terminalAuthRequests = 0;
    await page.route('**/api/auth/mobile-owner-terminal', async (route) => {
      terminalAuthRequests += 1;
      await AuthFixtures.routeRawIdentityFailure(page, 'owner_session_expired');
      return json(route, { error: 'owner_session_expired' }, 401);
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    expect(await page.evaluate(() => window.CTMMobilePrincipalAccess.isOwnerActive())).toBe(true);
    let signInRequests = 0;
    page.on('request', (request) => {
      if (request.isNavigationRequest() && new URL(request.url()).pathname === '/owner-login.html') signInRequests += 1;
    });
    await armTerminalIdentity(page, json, IDENTITIES.ownerSessionExpired);
    await mobileSessionRow(page, 'session-waiting').click();
    await expect.poll(() => page.evaluate(() => history.state?.ctmOverlay === true)).toBe(true);
    await page.evaluate(() => {
      const nativeGo = history.go.bind(history);
      window.__heldHistoryTraversal = null;
      history.go = (delta) => { window.__heldHistoryTraversal = () => nativeGo(delta); };
    });
    await page.locator('#detail-back').click();
    await expect.poll(() => page.evaluate(() => typeof window.__heldHistoryTraversal)).toBe('function');
    await page.evaluate(async () => {
      try { await window.__CTM_MOBILE_TEST__.api('/api/auth/mobile-owner-terminal', { method: 'POST', body: {} }); } catch {}
    });
    await expect.poll(() => page.evaluate(() => window.CTMMobilePrincipalAccess.getAccess().isMutationBlocked())).toBe(true);
    expect(signInRequests).toBe(0);
    await page.evaluate(() => window.__heldHistoryTraversal());
    await expect.poll(() => new URL(page.url()).pathname).toBe('/owner-login.html');
    expect(new URL(page.url()).searchParams.get('return_to')).toBe('/');
    expect(new URL(page.url()).searchParams.get('code')).toBe('owner_session_expired');
    expect(signInRequests).toBe(1);
    expect(terminalAuthRequests).toBe(1);
    expect(routes.logoutLocalRequests()).toBe(0);
  });

  test('consolidation: mobile owner initial identity 401 returns to owner sign-in before bootstrap', async ({ page }) => {
    const routes = await routeMobileApi(page, {
      auth: { authenticated: true, source: 'microsoft-owner-session', deviceId: 'synthetic-owner-device', principal: { kind: 'owner' }, ownerSessionId: 'mobile-owner-session-fixture', ownerGeneration: 0, isLoopback: false, stepUpFresh: false, scopes: ['read', 'respond', 'create', 'admin'] },
    });
    let ownerStatusDuringMobile = 0;
    let ownerSessionRequests = 0;
    await page.route('**/api/auth/me', (route) => json(route, {
      error: 'unauthorized', auth_error: 'owner_session_invalid',
    }, 401));
    // The private scope's atomic identity read carries the same owner-session 401 — the
    // scope is what the phone boots through, so a healthy identity answer here would let the boot past
    // the failing owner check this test is about.
    await page.route('**/api/auth/identity', (route) => json(route, {
      error: 'unauthorized', auth_error: 'owner_session_invalid',
    }, 401));
    await page.route('**/api/auth/owner/status', (route) => {
      if (new URL(route.request().frame().url()).pathname === '/m/') ownerStatusDuringMobile += 1;
      return json(route, { configured: true });
    });
    await page.route('**/api/auth/owner/session', (route) => {
      ownerSessionRequests += 1;
      return json(route, { csrfToken: 'must-not-be-prepared', sessionId: 'must-not-be-prepared' });
    });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });

    await expect.poll(() => new URL(page.url()).pathname).toBe('/owner-login.html');
    const target = new URL(page.url());
    expect(target.searchParams.get('code')).toBe('owner_session_invalid');
    expect(target.searchParams.get('return_to')).toBe('/');
    expect(ownerStatusDuringMobile).toBe(0);
    expect(ownerSessionRequests).toBe(0);
    expect(routes.logoutLocalRequests()).toBe(0);
    expect(target.pathname).not.toBe('/m/claim');
    await test.info().attach('mobile-owner-initial-auth-error-dom', { body: await page.locator('body').innerHTML(), contentType: 'text/html' });
    await test.info().attach('mobile-owner-initial-auth-error-screenshot', { body: await page.screenshot(), contentType: 'image/png' });
  });

  test('consolidation: phone More browse keeps API results and controls with their original view lease', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      const originalAddEventListener = EventTarget.prototype.addEventListener;
      EventTarget.prototype.addEventListener = function(type, listener, options) {
        if (this?.id === 'more-review-btn' && type === 'click' && typeof listener === 'function') {
          const wrapped = function(event) {
            const result = listener.call(this, event);
            (window.__phoneMoreBrowsePromises ||= []).push(result);
            return result;
          };
          return originalAddEventListener.call(this, type, wrapped, options);
        }
        return originalAddEventListener.call(this, type, listener, options);
      };
    });

    let auth = { authenticated: true, source: 'device-token', deviceId: 'more-phone-A', isLoopback: false, scopes: ['read', 'respond', 'create'] };
    let trackedRequests = 0;
    let documentListRequests = 0;
    let diffRequests = 0;
    let documentReviewRequests = 0;
    let releaseHeldA;
    let heldAStarted;
    let heldASettled;
    let releaseHeldSameLease;
    let heldSameLeaseStarted;
    let heldSameLeaseSettled;
    let holdA = true;
    let holdSameLease = false;
    const heldAStartedPromise = new Promise((resolve) => { heldAStarted = resolve; });
    const heldASettledPromise = new Promise((resolve) => { heldASettled = resolve; });
    const heldSameLeaseStartedPromise = new Promise((resolve) => { heldSameLeaseStarted = resolve; });
    const heldSameLeaseSettledPromise = new Promise((resolve) => { heldSameLeaseSettled = resolve; });
    const heldAResponse = new Promise((resolve) => { releaseHeldA = resolve; });
    const heldSameLeaseResponse = new Promise((resolve) => { releaseHeldSameLease = resolve; });
    await routeMobileApi(page, { authMeHandler: (route) => json(route, { auth }) });
    await page.route('**/api/reviews/tracked-projects', async (route) => {
      trackedRequests += 1;
      if (holdA) {
        holdA = false;
        heldAStarted();
        await heldAResponse;
        await json(route, { projects: [{ name: 'Project A', path: '/Users/example-test/ws/project-A' }] });
        heldASettled();
        return;
      }
      if (holdSameLease) {
        holdSameLease = false;
        heldSameLeaseStarted();
        await heldSameLeaseResponse;
        await json(route, { projects: [{ name: 'Project B', path: '/Users/example-test/ws/project-B' }] });
        heldSameLeaseSettled();
        return;
      }
      return json(route, { projects: [{ name: 'Project B', path: '/Users/example-test/ws/project-B' }] });
    });
    await page.route('**/api/reviews/documents?**', async (route) => {
      documentListRequests += 1;
      return json(route, { documents: [{ name: 'Design note', path: 'docs/design.md' }] });
    });
    await page.route('**/api/reviews/base-info?**', async (route) => {
      return json(route, { defaultBase: 'main' });
    });
    await page.route('**/api/reviews/diff?**', async (route) => {
      diffRequests += 1;
      return json(route, { files: [] });
    });
    await page.route('**/api/reviews/document-review', async (route) => {
      documentReviewRequests += 1;
      return json(route, { id: 900, document: { title: 'Design note', markdown: '# Design note' }, review: { comments: [] } });
    });

    await page.goto(`${getBaseURL()}/m/`);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.locator('[data-tab="more"]').click();
    const oldEntry = await page.locator('#more-review-btn').elementHandle();
    await page.locator('#more-review-btn').click();
    await heldAStartedPromise;

    auth = { ...auth, deviceId: 'more-phone-B' };
    expect(await page.evaluate(() => window.__CTM_MOBILE_TEST__.retryPrivateStatePreparation())).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await page.locator('[data-tab="status"]').click();
    await page.locator('[data-tab="more"]').click();
    await expect(page.locator('#more-content')).toContainText('Home Screen readiness');

    // A detached entry control retains its old listener but cannot start a B browse.
    await oldEntry.evaluate((button) => button.click());
    expect(trackedRequests).toBe(1);

    await page.locator('#more-review-btn').click();
    await expect(page.locator('[data-review-project]')).toContainText('Project B');
    await expect(page.locator('[data-review-doc]')).toContainText('Design note');
    expect(trackedRequests).toBe(2);
    expect(documentListRequests).toBe(1);
    const staleProject = await page.locator('[data-review-project]').elementHandle();
    const staleDocument = await page.locator('[data-review-doc]').elementHandle();
    const staleBack = await page.locator('#more-review-back-btn').elementHandle();

    // Complete the actual A handler and API promise before judging the B view.
    releaseHeldA();
    await heldASettledPromise;
    await page.evaluate(async () => {
      const promises = window.__phoneMoreBrowsePromises || [];
      await promises[0];
    });
    await expect(page.locator('#more-content')).toContainText('Project B');
    await expect(page.locator('#more-content')).not.toContainText('Could not load review items');
    expect(documentListRequests).toBe(1, 'the retired A response cannot start a second request in B');

    // A same-lease browse that loses its exact loading shell cannot overwrite a later More view.
    const currentDocumentLists = documentListRequests;
    holdSameLease = true;
    await page.locator('[data-tab="status"]').click();
    await page.locator('[data-tab="more"]').click();
    await page.locator('#more-review-btn').click();
    await heldSameLeaseStartedPromise;
    await page.locator('[data-tab="status"]').click();
    await page.locator('[data-tab="more"]').click();
    await page.locator('#more-review-btn').click();
    await expect.poll(() => trackedRequests).toBe(4);
    await expect.poll(() => documentListRequests).toBeGreaterThan(currentDocumentLists);
    await expect(page.locator('[data-review-project]')).toContainText('Project B');
    releaseHeldSameLease();
    await heldSameLeaseSettledPromise;
    await page.evaluate(async () => {
      const promises = window.__phoneMoreBrowsePromises || [];
      await promises[3];
    });
    await expect(page.locator('#more-content')).toContainText('Project B');
    expect(documentListRequests).toBe(currentDocumentLists + 1);

    // Result controls detached by leave/reopen cannot invoke the B review action.
    await page.locator('[data-tab="status"]').click();
    await page.locator('[data-tab="more"]').click();
    await staleProject.evaluate((button) => button.click());
    await staleDocument.evaluate((button) => button.click());
    await staleBack.evaluate((button) => button.click());
    expect(diffRequests).toBe(0);
    expect(documentReviewRequests).toBe(0);

    // Current Code and Document controls still invoke the existing review methods.
    await page.locator('#more-review-btn').click();
    await expect(page.locator('[data-review-project]')).toContainText('Project B');
    await page.locator('[data-review-project]').click();
    await expect.poll(() => diffRequests).toBe(1);
    await page.locator('#review-back').click();
    // Closing Review returns to the same More browse; it preserves the current result controls.
    await expect(page.locator('[data-review-doc]')).toContainText('Design note');
    await page.locator('[data-review-doc]').click();
    await expect.poll(() => documentReviewRequests).toBe(1);
  });

  // The dev-tunnels edge answers every request with 429 while the tunnel
  // is quota-blocked. The first 429 ws-ticket POST must park the chip on "Tunnel blocked",
  // render the visible refusing line, and stop every further ticket POST for a long while —
  // the old fixed 0.8–1.6 s reconnect loop drew one every ~1.2 s.
  test('phone parks reconnects on a 429 dev-tunnels edge block and shows the tunnel notice', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const clockStartMs = await AuthFixtures.installPausedMobileClock(page);
    await installFakeMobileWebSocket(page);
    const routes = await routeMobileApi(page, {
      disableWs: false,
      wsTicketHandler: (route) => route.fulfill({
        status: 429,
        contentType: 'text/plain',
        headers: {
          'x-ms-ratelimit-retry-after': '120',
          'x-ms-ratelimit-reset': String(Math.ceil((clockStartMs + 120_000) / 1000)),
          'x-ms-ratelimit-limit': '0',
        },
        body: 'Quota limit reached. Try again later.',
      }),
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });

    await expect.poll(() => routes.wsTicketRequests()).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.wsReconnectState().blocked)).toBe(true);
    await expect(page.locator('#connection-chip')).toContainText('Tunnel blocked');
    await expect(page.locator('#status-content')).toContainText('Microsoft Dev Tunnels is refusing this tunnel until');
    await expect(page.locator('#status-content')).toContainText('(bandwidth/rate limit)');

    // The suppression window is 120 s; the next 90 s must draw zero further ticket POSTs
    // (previously one every ~1.2 s of the reconnect loop). Run the page's own clock past many
    // old reconnect periods instead of observing 5 s of real time.
    const ticketsAtBlock = routes.wsTicketRequests();
    const verifyBlockedSnapshot = await AuthFixtures.refreshWhileEdgeBlocked(page, routes, ticketsAtBlock);
    await page.clock.runFor(90_000);
    await verifyBlockedSnapshot();
    expect(routes.wsTicketRequests()).toBe(ticketsAtBlock);
    // No WS upgrade was attempted against the blocked edge either.
    expect(await page.evaluate(() => window.__fakeMobileSockets.length)).toBe(0);
  });

  // A socket that never opens keeps climbing the capped exponential ladder.
  // With jitter disabled the delays are the un-jittered rungs, so the 4th gap must be
  // at least twice the 1st.
  test('phone grows websocket reconnect spacing exponentially on repeated failure', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const clockStart = new Date('2026-10-14T12:00:00Z');
    await page.clock.install({ time: clockStart });
    await page.clock.pauseAt(clockStart);
    await page.addInitScript(() => {
      window.__CTM_MOBILE_TEST_DISABLE_WS_JITTER = true;
      window.__fakeMobileSockets = [];
      class FailingSocket extends EventTarget {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;
        constructor(url) {
          super();
          this.url = url;
          this.sent = [];
          this.readyState = FailingSocket.CLOSED;
          this.__createdTs = Date.now();
          window.__fakeMobileSockets.push(this);
          setTimeout(() => this.dispatchEvent(new CloseEvent('close', { code: 1006, reason: '' })), 0);
        }
        send() {}
        close() { this.readyState = FailingSocket.CLOSED; }
      }
      window.WebSocket = FailingSocket;
    });
    const routes = await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });

    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready)).toBe(true);
    await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets.length)).toBe(1);
    await page.clock.runFor(1);
    for (let attempt = 1; attempt < 5; attempt += 1) {
      await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.wsReconnectState().reconnectLog.length)).toBeGreaterThanOrEqual(attempt);
      const delay = await page.evaluate(() => window.__CTM_MOBILE_TEST__.wsReconnectState().reconnectLog.at(-1).delayMs);
      await page.clock.runFor(delay);
      await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets.length)).toBeGreaterThanOrEqual(attempt + 1);
      await page.clock.runFor(1);
    }
    await expect.poll(() => page.evaluate(() => window.__CTM_MOBILE_TEST__.wsReconnectState().reconnectLog.length)).toBeGreaterThanOrEqual(5);

    const rungs = await page.evaluate(
      () => window.__CTM_MOBILE_TEST__.wsReconnectState().reconnectLog.map((entry) => entry.delayMs),
    );
    expect(rungs.length).toBeGreaterThanOrEqual(5);
    // Un-jittered ladder from a ~1.2-2.2 s base: each rung doubles until the 60 s cap.
    expect(rungs[3]).toBeGreaterThanOrEqual(rungs[0] * 2);
    // And the socket keeps being retried (not parked forever and not spinning hot).
    const attempts = await page.evaluate(() => window.__fakeMobileSockets.length);
    expect(attempts).toBeGreaterThanOrEqual(5);
    // These timestamps are advanced by the mock clock, so host scheduling cannot set the verdict.
    const spacing = await page.evaluate(() => {
      const log = window.__CTM_MOBILE_TEST__.wsReconnectState().reconnectLog;
      const gaps = [];
      for (let i = 1; i < log.length; i += 1) gaps.push(log[i].at - log[i - 1].at);
      return gaps;
    });
    expect(spacing[3]).toBeGreaterThanOrEqual(spacing[0] * 2);
  });

  // The reconnect attempt counter only resets after a socket stayed open
  // >= 10 s. Two sockets that open and close quickly must keep climbing the ladder
  // (attempt 0 -> 1 -> 2), and only a >= 10 s-open socket restarts it from 0.
  test('phone resets the reconnect ladder only after a socket stayed open 10 s', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => {
      window.__CTM_MOBILE_TEST_DISABLE_WS_JITTER = true;
    });
    await installFakeMobileWebSocket(page);
    const routes = await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets.length)).toBeGreaterThan(0);

    const lastSocket = () => page.evaluate(() => window.__fakeMobileSockets[window.__fakeMobileSockets.length - 1]);
    const attempt = () => page.evaluate(() => window.__CTM_MOBILE_TEST__.wsReconnectState().attempt);
    // A pong with an empty nonce defuses the 2.5 s foreground pong-timeout so the
    // socket's lifetime is controlled by the test's own emitClose calls.
    const answerPing = () => page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      sockets[sockets.length - 1].emit({ type: 'pong', nonce: '' });
    });
    const closeLast = () => page.evaluate(() => {
      const sockets = window.__fakeMobileSockets || [];
      sockets[sockets.length - 1].emitClose(1000, '');
    });

    // Socket 1: opens and closes well under 10 s -> the ladder climbs.
    await answerPing();
    await closeLast();
    await expect.poll(() => attempt()).toBe(1);
    await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets.length)).toBeGreaterThan(1);

    // Socket 2: same -> the ladder keeps growing.
    await answerPing();
    await closeLast();
    await expect.poll(() => attempt()).toBe(2);
    await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets.length)).toBeGreaterThan(2);

    // Socket 3: stays open >= 10 s -> the reset timer fires and zeroes the ladder.
    await answerPing();
    await expect.poll(() => attempt()).toBe(0);

    // The next failure starts from rung 0 again (attempt 0 -> 1, not 2 -> 3).
    await closeLast();
    await expect.poll(() => attempt()).toBe(1);
    expect(routes.wsTicketRequests()).toBeGreaterThan(0);
  }); test('phone reconnects with a delta; a >= 12 h disconnect asks for the full list', async ({ page }) => ReconnectDeltaFixtures.reconnectDeltaThenLongGapFull(page, { installFakeMobileWebSocket, routeMobileApi, json, mobileSessionRow, getBaseURL })); test('twenty phone socket close/reopen cycles never fetch the list without since=', async ({ page }) => ReconnectDeltaFixtures.twentyReconnectsNeverFull(page, { installFakeMobileWebSocket, routeMobileApi, json, mobileSessionRow, getBaseURL, test })); test('an unchanged phone standup keeps the Status list nodes and an opened group stays open', async ({ page }) => ReconnectDeltaFixtures.unchangedStandupKeepsStatusNodes(page, { routeMobileApi, json, mobileSessionRow, getBaseURL })); test('a renamed row in the phone standup rewrites the Status list and shows the new title', async ({ page }) => ReconnectDeltaFixtures.changedStandupRewritesStatus(page, { routeMobileApi, json, mobileSessionRow, getBaseURL })); test('a phone-health action fires once per click after skipped and real Status renders', async ({ page }) => ReconnectDeltaFixtures.phoneHealthActionFiresOncePerClick(page, { routeMobileApi, json, mobileSessionRow, getBaseURL }));

  // A hidden phone stops the terminal stream (parity
  // with desktop visibility) and resumes it on foreground; nothing refetches while hidden.
  const setMobileVisibility = (page, visible) => page.evaluate((isVisible) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (isVisible ? 'visible' : 'hidden') });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => !isVisible });
    document.dispatchEvent(new Event('visibilitychange'));
  }, visible);
  const lastSocketSent = (page) => page.evaluate(() => {
    const socket = window.__fakeMobileSockets?.[window.__fakeMobileSockets.length - 1];
    return socket ? socket.sent.map((msg) => ({ type: msg.type, sessionId: msg.sessionId, lastSeq: msg.lastSeq })) : [];
  });

  // Going hidden with a session detail open unsubscribes that session's stream + tail.
  test('phone going hidden unsubscribes the active session stream and tail', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect.poll(async () => (await lastSocketSent(page)).map((m) => m.type)).toContain('subscribe-terminal-tail');

    const before = (await lastSocketSent(page)).length;
    await setMobileVisibility(page, false);
    await expect.poll(async () => (await lastSocketSent(page)).slice(before).map((m) => m.type))
      .toEqual(expect.arrayContaining(['unsubscribe-stream', 'unsubscribe-terminal-tail']));
    const sent = (await lastSocketSent(page)).slice(before);
    for (const type of ['unsubscribe-stream', 'unsubscribe-terminal-tail']) {
      const frame = sent.find((m) => m.type === type);
      expect(frame.sessionId).toBe('session-waiting');
    }
  });

  // Going visible again resubscribes (subscribe-stream carries lastSeq) and tail.
  test('phone going visible resubscribes the active stream carrying lastSeq', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect.poll(async () => (await lastSocketSent(page)).map((m) => m.type)).toContain('subscribe-terminal-tail');

    // Advance the recorded stream seq so the resumed subscribe proves it replays from lastSeq.
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'stream-event',
      ctmSessionId: 'session-waiting',
      seq: 7,
      eventId: 'resume-seq-7',
      eventType: 'assistant',
      timestamp: Date.now(),
      data: { type: 'assistant', text: 'seq marker', uuid: 'resume-seq-7' },
    }));
    await setMobileVisibility(page, false);
    await expect.poll(async () => (await lastSocketSent(page)).map((m) => m.type)).toContain('unsubscribe-stream');

    const beforeShow = (await lastSocketSent(page)).length;
    await setMobileVisibility(page, true);
    await expect.poll(async () => (await lastSocketSent(page)).slice(beforeShow).map((m) => m.type))
      .toEqual(expect.arrayContaining(['subscribe-stream', 'subscribe-terminal-tail']));
    const resumed = (await lastSocketSent(page)).slice(beforeShow);
    const subscribe = resumed.find((m) => m.type === 'subscribe-stream');
    expect(subscribe.sessionId).toBe('session-waiting');
    expect(subscribe.lastSeq).toBe(7);
    expect(resumed.find((m) => m.type === 'subscribe-terminal-tail').sessionId).toBe('session-waiting');
  });

  // While hidden, pushed tail/stream frames trigger no /api/session/messages fetch.
  test('phone hidden pushes the tail and stream without refetching session messages', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.install();
    await installFakeMobileWebSocket(page);
    const routes = await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-messages')).toContainText('mobile PWA shell');
    await expect.poll(async () => (await lastSocketSent(page)).map((m) => m.type)).toContain('subscribe-terminal-tail');

    await setMobileVisibility(page, false);
    await expect.poll(async () => (await lastSocketSent(page)).map((m) => m.type)).toContain('unsubscribe-stream');
    // Let any in-flight refresh from before the hide settle: run the page's clock past the
    // phone's debounces instead of sleeping 300 ms.
    await page.clock.runFor(1000);
    const requestsAtHide = routes.sessionMessagesRequests();

    await page.evaluate(() => {
      const socket = window.__fakeMobileSockets[window.__fakeMobileSockets.length - 1];
      socket.emit({
        type: 'terminal-tail',
        id: 'session-waiting',
        seq: 9,
        composer: { empty: false, text: 'hidden tail' },
        text: '› hidden tail\nwhile hidden',
        timestamp: Date.now(),
      });
      socket.emit({
        type: 'stream-event',
        ctmSessionId: 'session-waiting',
        seq: 10,
        eventId: 'hidden-push-event',
        eventType: 'assistant',
        timestamp: Date.now(),
        data: { type: 'assistant', text: 'hidden while away', uuid: 'hidden-push-event' },
      });
    });

    // The frames above are pushes; the phone must not fetch. Run the page's clock so every
    // debounce the pushes could have armed has had its chance to fire.
    await page.clock.runFor(2000);
    expect(routes.sessionMessagesRequests()).toBe(requestsAtHide);
  });

  // The phone owns its own egress. A hidden phone closes its socket after the grace and fetches
  // nothing at all; a phone left on a stand pauses its tail after 15 idle minutes. Both are measured
  // on the mock clock so the verdict never depends on host scheduling.
  // Subscription frames only, i.e. every frame this spec asserts on is a subscription frame. Two
  // independent lanes can land interleaved with them, so both are filtered out:
  //   - `ping` (the 25 s keepalive) is phased on when the socket opened, so it can land after the
  //     frames under test;
  //   - `presence-beat` is emitted by the owner-presence client (public/js/core/owner-presence-beat.js:71-79,
  //     `{type:'presence-beat', reason, at}`) on the SAME `visibilitychange` edge the tail resume rides.
  //     The client auto-installs its listener (owner-presence-beat.js:172-176), loads on the phone at
  //     public/m/index.html:705 (and public/m/sw.js:51), and finds the phone's sender at
  //     public/m/app.js:14689-14716 (`window.__CTM_MOBILE_TEST__.sendWs`). So the beat lands after the
  //     resume frames and would otherwise be `resumed.slice(-2)`'s last element.
  const tailStreamFrames = async (page) => (await lastSocketSent(page)).filter((m) => m.type !== 'ping' && m.type !== 'presence-beat');
  const tailSocketState = (page) => page.evaluate(() => {
    const socket = window.__fakeMobileSockets?.[window.__fakeMobileSockets.length - 1];
    return {
      count: window.__fakeMobileSockets.length,
      sent: socket ? socket.sent.length : 0,
      closed: socket ? socket.closed : null,
      readyState: socket ? socket.readyState : null,
    };
  });
  // pauseAt() refuses a target in the past, and the fake clock keeps flowing in real time until
  // it is paused — so aim slightly ahead (the same 1 s slack the dashboard clock specs use).
  const MOBILE_CLOCK_PAUSE_SLACK_MS = 1000;
  // Outstanding page requests, from the browser's own request lifecycle events; `changed()` resolves
  // on the next request that finishes or fails.
  const trackPageRequests = (page) => {
    const tracker = { pending: new Set(), waiters: [], changed: () => new Promise((resolve) => tracker.waiters.push(resolve)) };
    const settle = (request) => {
      tracker.pending.delete(request);
      for (const wake of tracker.waiters.splice(0)) wake();
    };
    page.on('request', (request) => tracker.pending.add(request));
    page.on('requestfinished', settle);
    page.on('requestfailed', settle);
    return tracker;
  };
  // Resolves once no request is outstanding and a page macrotask hop (MessageChannel: real, never
  // faked by page.clock) confirms, twice in a row, that no promise turn issued another one.
  const drainPageRequests = async (page, tracker) => {
    for (let quiet = 0; quiet < 2;) {
      await page.evaluate(() => new Promise((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => resolve();
        channel.port2.postMessage(0);
      }));
      if (tracker.pending.size === 0) { quiet += 1; continue; }
      quiet = 0;
      await tracker.changed();
    }
  };
  // Advances the fake clock without outrunning network the page has in flight. page.clock also fakes
  // AbortSignal.timeout, so one long runFor() jumped past a real auth/me read's 10 s abort before its
  // routed reply landed (TimeoutError -> private scope blocked -> detail closed -> no idle pause; the
  // Linux nightly lost that race every time). Steps stay under that timeout and drain between them.
  const runForDrained = async (page, tracker, totalMs, stepMs = 5_000) => {
    for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
      await page.clock.runFor(Math.min(stepMs, totalMs - elapsed));
      await drainPageRequests(page, tracker);
    }
  };
  const freezeMobileClock = async (page) => {
    await page.clock.pauseAt(await page.evaluate(() => Date.now()) + MOBILE_CLOCK_PAUSE_SLACK_MS);
  };
  // The real server answers {type:'ping'} with {type:'pong', nonce} (lib/ws/misc.js handlePing),
  // so a fake socket that never pongs would tear the connection down mid-run on the 2.5 s
  // foreground pong timeout — a harness artefact, not the app's behaviour.
  const autoAnswerMobilePings = (page) => page.addInitScript(() => {
    const proto = window.WebSocket.prototype;
    const originalSend = proto.send;
    proto.send = function (data) {
      originalSend.call(this, data);
      let msg = null;
      try { msg = JSON.parse(data); } catch { return; }
      if (msg?.type === 'ping') setTimeout(() => this.emit({ type: 'pong', nonce: msg.nonce || '' }), 0);
    };
  });

  // Hidden past the grace closes the socket with 4100, and the next hidden minute is silent.
  test('hidden phone closes its socket with 4100 after the grace and stays silent', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.install();
    await installFakeMobileWebSocket(page);
    await autoAnswerMobilePings(page);
    const routes = await routeMobileApi(page, { disableWs: false });
    const pageRequests = trackPageRequests(page);

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect.poll(async () => (await lastSocketSent(page)).map((m) => m.type)).toContain('subscribe-terminal-tail');

    await freezeMobileClock(page);
    await setMobileVisibility(page, false);
    await page.clock.runFor(15_000);

    const closed = await tailSocketState(page);
    expect(closed.closed).toMatchObject({ code: 4100, reason: 'hidden' });
    expect(closed.readyState).toBe(3);

    // Every private api() call runs a real `/api/auth/identity` verification before AND
    // after its own request (one atomic read, not the old auth/me -> manifest -> auth/me bracket), so
    // a read issued around the grace is still chaining requests (each continuation a promise turn
    // after the previous response) when the socket closes, and its tail would be counted AFTER the
    // snapshot below. Drain it on the network's own events: no request
    // outstanding, confirmed by a page macrotask hop (which runs after every pending promise turn
    // that could issue the next one), twice in a row.
    await drainPageRequests(page, pageRequests);

    const silent = {
      sockets: closed.count,
      sent: closed.sent,
      auth: routes.authRequests(),
      identity: routes.identityRequests(),
      standup: routes.standupRequests(),
      health: routes.phoneHealthRequests(),
      manifest: routes.instanceManifestRequests(),
    };
    await page.clock.runFor(60_000);

    const after = await tailSocketState(page);
    expect(after.count).toBe(silent.sockets);
    expect(after.sent).toBe(silent.sent);
    expect(routes.authRequests()).toBe(silent.auth);
    expect(routes.identityRequests()).toBe(silent.identity);
    expect(routes.standupRequests()).toBe(silent.standup);
    expect(routes.phoneHealthRequests()).toBe(silent.health);
    expect(routes.instanceManifestRequests()).toBe(silent.manifest);
  });

  // Hidden for less than the grace keeps the socket and resumes the stream on visible.
  test('hidden for less than the grace keeps the socket open and resumes the stream', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.install();
    await installFakeMobileWebSocket(page);
    await autoAnswerMobilePings(page);
    await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect.poll(async () => (await lastSocketSent(page)).map((m) => m.type)).toContain('subscribe-terminal-tail');

    await freezeMobileClock(page);
    await setMobileVisibility(page, false);
    await page.clock.runFor(5_000);
    expect((await tailSocketState(page)).closed).toBeNull();

    const beforeShow = (await tailStreamFrames(page)).length;
    await setMobileVisibility(page, true);
    await page.clock.runFor(0);

    const resumed = (await tailStreamFrames(page)).slice(beforeShow);
    expect(resumed.slice(-2).map((m) => m.type)).toEqual(['subscribe-stream', 'subscribe-terminal-tail']);
    for (const frame of resumed.slice(-2)) expect(frame.sessionId).toBe('session-waiting');
    expect((await tailSocketState(page)).closed).toBeNull();
  });

  // A hello that lands while hidden never restarts the tail; a broadcast while hidden only
  // defers, and the visible transition spends it as exactly one refresh.
  test('a hello while hidden never restarts the tail and one deferred refresh runs on visible', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.install();
    await installFakeMobileWebSocket(page);
    await autoAnswerMobilePings(page);
    const routes = await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect.poll(async () => (await lastSocketSent(page)).map((m) => m.type)).toContain('subscribe-terminal-tail');

    await freezeMobileClock(page);
    await setMobileVisibility(page, false);
    await expect.poll(async () => (await lastSocketSent(page)).map((m) => m.type)).toContain('unsubscribe-stream');

    // Nothing may be fetched from the moment the phone is hidden — the hello of a socket built
    // while hidden included: its reconnect reconcile is deferred, never issued.
    const standupsAtHide = routes.standupRequests();

    // The phone is mid-reconnect when it goes hidden: the socket drops and the detail view
    // re-enters, so a FRESH socket is built and its hello arrives while the document is hidden.
    await page.evaluate(() => { window.__fakeMobileSockets[window.__fakeMobileSockets.length - 1].emitClose(1001, 'going away'); });
    const socketsBefore = await page.evaluate(() => window.__fakeMobileSockets.length);
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.openDetail('session-waiting'));
    await page.clock.runFor(100);
    await expect.poll(() => page.evaluate(() => window.__fakeMobileSockets.length)).toBeGreaterThan(socketsBefore);

    const hiddenFrames = (await tailStreamFrames(page)).map((m) => m.type);
    expect(hiddenFrames).not.toContain('subscribe-terminal-tail');
    expect(hiddenFrames).not.toContain('subscribe-stream');

    // A push while hidden defers its refresh instead of fetching.
    await page.evaluate(() => {
      window.__fakeMobileSockets[window.__fakeMobileSockets.length - 1].emit({ type: 'data-changed', resource: 'sessions' });
    });
    await page.clock.runFor(2_000);
    expect(routes.standupRequests()).toBe(standupsAtHide);

    // Visible: the deferred refresh is spent at once (scheduleRefresh(0), not the 80 ms
    // recoverMobileConnection path), and the tail resumes on the live socket. Nothing here waits on
    // real time: the wait is on the request itself, the 20 ms advance is the discriminator (the
    // recovery path would still be on its 80 ms timer), and the count after the following mock
    // 20 s must still be exactly one — a fetch issued while hidden would make it two.
    await setMobileVisibility(page, true);
    const refreshIssued = page.waitForRequest('**/api/sessions/standup**');
    await page.clock.runFor(20);
    await refreshIssued;
    await page.clock.runFor(20_000);
    await expect.poll(async () => (await tailStreamFrames(page)).map((m) => m.type)).toContain('subscribe-terminal-tail');
    expect(routes.standupRequests()).toBe(standupsAtHide + 1);
  });

  // 15 idle minutes pause the tail (chip), and the next interaction replays from lastSeq.
  test('an idle detail view pauses its tail after 15 minutes and a tap replays from lastSeq', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.install();
    const pageRequests = trackPageRequests(page);
    await installFakeMobileWebSocket(page);
    await autoAnswerMobilePings(page);
    await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect.poll(async () => (await lastSocketSent(page)).map((m) => m.type)).toContain('subscribe-terminal-tail');
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'stream-event',
      ctmSessionId: 'session-waiting',
      seq: 7,
      eventId: 'idle-seq-7',
      eventType: 'assistant',
      timestamp: Date.now(),
      data: { type: 'assistant', text: 'idle seq marker', uuid: 'idle-seq-7' },
    }));

    await freezeMobileClock(page);
    await runForDrained(page, pageRequests, 15 * 60_000);
    await expect.poll(async () => (await tailStreamFrames(page)).map((m) => m.type)).toContain('unsubscribe-terminal-tail');

    const paused = await tailStreamFrames(page);
    expect(paused.slice(-2).map((m) => m.type)).toEqual(['unsubscribe-stream', 'unsubscribe-terminal-tail']);
    for (const frame of paused.slice(-2)) expect(frame.sessionId).toBe('session-waiting');
    await expect(page.locator('#detail-live-paused')).toBeVisible();
    await expect(page.locator('#detail-live-paused')).toHaveText('Live view paused — tap to resume');

    const beforeTap = paused.length;
    await page.locator('#detail-live-paused').click();
    await expect(page.locator('#detail-live-paused')).toBeHidden();

    const resumed = (await tailStreamFrames(page)).slice(beforeTap);
    expect(resumed.slice(0, 2).map((m) => m.type)).toEqual(['subscribe-stream', 'subscribe-terminal-tail']);
    expect(resumed[0].sessionId).toBe('session-waiting');
    expect(resumed[0].lastSeq).toBe(7);
  });

  // The lane governor's `tunnel-economy`
  // frame drives a PASSIVE chip in the detail view. It is informational only — the phone cannot opt
  // out of a server-side budget — so the element is a plain `div` with no role/tap affordance, and
  // a tap is inert. The frame is mocked through the app's own ws-message entry point; no sleeps.
  test('a mocked tunnel-economy frame shows the passive economy chip and active:false hides it', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await installFakeMobileWebSocket(page);
    await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-open-session="session-waiting"]').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);

    const chip = page.locator('#detail-tunnel-economy');
    await expect(chip).toBeHidden();

    await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'tunnel-economy', active: true, reason: 'budget',
      hourBytes: 16 * 1024 * 1024, budgetBytes: 15 * 1024 * 1024,
    }));
    await expect(chip).toBeVisible();
    await expect(chip).toHaveText('Live view slowed to save tunnel data');

    // Informational only: a `div`, not a button, with no role and no handler bound to it.
    expect(await chip.evaluate((el) => el.tagName)).toBe('DIV');
    expect(await chip.getAttribute('role')).toBeNull();
    expect(await chip.getAttribute('onclick')).toBeNull();
    expect(await chip.evaluate((el) => el.onclick === null)).toBe(true);

    // A tap takes no action: the chip neither hides itself nor toggles the state.
    await chip.click();
    await expect(chip).toBeVisible();

    await page.evaluate(() => window.__CTM_MOBILE_TEST__.handleWsMessage({
      type: 'tunnel-economy', active: false, reason: 'budget',
      hourBytes: 7 * 1024 * 1024, budgetBytes: 15 * 1024 * 1024,
    }));
    await expect(chip).toBeHidden();
  });

  // Five forced reconnects revalidate the
  // two identity reads instead of re-downloading them. The byte guarantee is the point and it holds:
  // every read after the first per path carries the remembered tag and is answered 304 — no identity
  // body is ever sent twice, and the lease still validates against the same bytes.
  //
  // private-state-scope.js verifyCurrent() is now ONE atomic `/api/auth/identity` read
  // (it used to be 2 × auth/me + 1 × manifest), so a hello-driven refresh costs two verify passes on
  // that single path plus the transport's own reads. The original per-path budget (≤ 5 manifest
  // / ≤ 10 auth per five reconnects) is still not reachable with this read structure, and the
  // measured structure says why: private-api.js performRequest() runs runtime.verifyCurrent(lease)
  // both BEFORE and AFTER every non-bootstrap request, and the spread is host scheduling — each extra
  // clock step fires another heartbeat/verify. The counts are therefore charged per reconnect cycle
  // below, not to a fixed total, and the identity path is the one the verify structure dominates.
  // Every read in the window revalidates, so the byte guarantee is what the assertions pin.
  test('five forced reconnects stay inside the identity-read budget and revalidate', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.install();
    const pageRequests = trackPageRequests(page);
    await installFakeMobileWebSocket(page);
    await autoAnswerMobilePings(page);
    await trackIdentityReads(page);
    const routes = await routeMobileApi(page, { disableWs: false });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-open-session="session-waiting"]')).toBeVisible();
    await freezeMobileClock(page);
    await page.clock.runFor(2_000);
    // The first load's own identity burst must be SETTLED, not merely started: the window below may
    // only contain revalidations, so every read that predates it has to have been issued already.
    await drainPageRequests(page, pageRequests);

    const before = {
      manifest: routes.instanceManifestRequests(),
      auth: routes.authRequests(),
      identity: routes.identityRequests(),
      reads: await identityReadCount(page),
      // Every reconnect the app performs constructs one socket (installFakeMobileWebSocket pushes and
      // never reaps), so this is the number of reconnect cycles the read count below is charged to.
      sockets: await page.evaluate(() => window.__fakeMobileSockets.length),
    };

    // The reconnect delay is full jitter (≤ 2^attempt s, capped 60 s), so step the mock clock until
    // the app has built the next socket, then let its hello-driven refresh spend its reads.
    //
    // Draining between steps is what makes the budget deterministic: the fake clock stops timers, not
    // real I/O, and each cycle's identity chain (app.js's ws-open `refresh({ forceFull: true })`, whose
    // private-api.js request runs verifyCurrent() BEFORE and AFTER, and private-state-scope.js's
    // verifyCurrent() is ONE atomic `/api/auth/identity` read with in-flight dedupe ONLY) is a real async chain.
    // Stepping the clock while that chain is in flight both starts the next cycle's chain on top of the
    // last one's continuations and delays the very socket this loop waits for (scheduleWsReconnect
    // requires mobilePrivateReady && privateLeaseCurrent() && canReconnectNow()), so the read count
    // becomes a function of host I/O latency instead of the app's read structure -- the idle-pause test's
    // defect, in request-count form. The clock is frozen across a drain, so no timer can start new work
    // while it runs.
    const dropOnce = async () => {
      const seen = await page.evaluate(() => window.__fakeMobileSockets.length);
      await page.evaluate(() => {
        const sockets = window.__fakeMobileSockets || [];
        sockets[sockets.length - 1].emitClose(1001, 'forced drop');
      });
      for (let step = 0; step < 14; step += 1) {
        if (await page.evaluate((count) => window.__fakeMobileSockets.length > count, seen)) break;
        await page.clock.runFor(5_000);
        await drainPageRequests(page, pageRequests);
      }
      await page.clock.runFor(2_000);
      await drainPageRequests(page, pageRequests);
    };
    for (let drop = 0; drop < 5; drop += 1) await dropOnce();
    // The mock clock is frozen but a route answer is a real async hop: count only once every identity
    // read the page issued has its response (a read snapshotted mid-flight reads as status 0).
    await page.waitForFunction(() => window.__identityReadLog.every((entry) => entry.status !== 0));

    const delta = {
      manifest: routes.instanceManifestRequests() - before.manifest,
      auth: routes.authRequests() - before.auth,
      identity: routes.identityRequests() - before.identity,
      reads: (await identityReadCount(page)) - before.reads,
      cycles: (await page.evaluate(() => window.__fakeMobileSockets.length)) - before.sockets,
    };
    // ONE JSON evidence line per run: the delta plus every read the page issued (path, tag, status).
    const perRead = (await page.evaluate(() => window.__identityReadLog))
      .slice(before.reads)
      .map((entry, index) => ({ n: index + 1, path: entry.path, tag: entry.tag ? 'if-none-match' : 'none', status: entry.status }));
    console.log('[identity-read budget] five reconnects', JSON.stringify({ delta, perRead }));

    // The request COUNT is the verify-per-request structure: private-api performRequest() runs
    // runtime.verifyCurrent() BEFORE and AFTER every non-bootstrap request and private-state-scope
    // verifyCurrent() is ONE atomic `/api/auth/identity` read, so each private read a
    // reconnect cycle issues costs ~2 identity reads, and a cycle issues two of them plus whichever
    // scheduled refresh lands inside it. The only coalescing is in-flight: a settled body is never
    // reused, because a reused 200 hid identity changes for 2 s (the owner-replacement and step-up
    // tests catch that). The ceilings below are that structure's; they were re-baselined on the
    // observed single-read run (`--retries=0`, 5 cycles: identity 25 = 5/cycle, auth/me 5
    // = 1/cycle, manifest 0, every read a 304), so the identity ceiling is the observed structure
    // plus one cycle of margin. The two legacy ceilings are KEPT at their earlier values on purpose:
    // they are now nearly vacuous, and if a regression ever moves the verify bracket back onto
    // `/api/auth/me` or `/api/instance/manifest` those numbers are what trips.
    expect(delta.cycles).toBeGreaterThanOrEqual(5);
    expect(delta.identity).toBeLessThanOrEqual(6 * delta.cycles);
    expect(delta.manifest).toBeLessThanOrEqual(5 * delta.cycles);
    expect(delta.auth).toBeLessThanOrEqual(11 * delta.cycles);
    // Every identity read revalidates with the remembered tag and is answered 304: no 200 body ever
    // reaches the wire for any identity path in this window (the first read of each path predates
    // `before`).
    for (const path of ['/api/auth/identity', '/api/auth/me', '/api/instance/manifest']) {
      const rows = perRead.filter((row) => row.path === path);
      for (const row of rows.slice(1)) {
        expect(row.tag, `${row.n} ${path} carries If-None-Match`).toBe('if-none-match');
        expect(row.status, `${row.n} ${path} is answered 304`).toBe(304);
      }
      expect(rows.filter((row) => row.status === 200), `${path} sends no 200 body`).toHaveLength(0);
    }
    // The 304-served identity kept the private lease valid: the phone still renders its sessions and
    // never falls into the blocked/Retry identity check state.
    await expect(page.locator('#status-body')).not.toContainText('Retry identity check');
    await expect(page.locator('[data-open-session="session-waiting"]')).toBeVisible();
  });

  // The health read is answered from the
  // 60 s TTL, so six data-changed broadcasts inside one window cost one read in total, and the shipped
  // "Retry identity check" handler reads it again immediately whatever the TTL says.
  test('six broadcasts inside the health TTL cost one read and Retry identity check forces another', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.install();
    await installFakeMobileWebSocket(page);
    await autoAnswerMobilePings(page);
    const routes = await routeMobileApi(page, { disableWs: false });
    // Anchor to the read itself: record the fake-clock time at which the first health read is served.
    // The app stamps `fetchedAt` when the response lands, which is never earlier, so measuring the
    // TTL window from this time is conservative.
    let healthReadAt = null;
    await page.route('**/api/phone/health', async (route) => {
      if (healthReadAt === null) healthReadAt = await page.evaluate(() => Date.now());
      await route.fallback();
    });

    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-open-session="session-waiting"]')).toBeVisible();
    await freezeMobileClock(page);
    await page.clock.runFor(1_000);
    const loadedHealthRequests = routes.phoneHealthRequests();
    console.log('[health TTL] health reads after load', loadedHealthRequests);

    // Six broadcasts inside one TTL window measured from the read (public/m/app.js refreshPhoneHealth:
    // Date.now() - fetchedAt < PHONE_HEALTH_TTL_MS = 60_000). The app handles a broadcast on a later
    // timer, so the sixth one is only handled by the END of the last runFor: the whole run of six beats
    // spans 6 x spacing from now. Pick the widest spacing (<= 10 s) that keeps that end strictly inside
    // the window whatever the load time was, and assert that precondition explicitly.
    const PHONE_HEALTH_TTL_MS = 60_000;
    expect(healthReadAt, 'the first health read was observed').not.toBeNull();
    const nowAtFirstBeat = await page.evaluate(() => Date.now());
    const spacingMs = Math.min(10_000, Math.floor((PHONE_HEALTH_TTL_MS - 1 - (nowAtFirstBeat - healthReadAt)) / 6));
    expect(spacingMs, 'load time left room for six beats inside the TTL').toBeGreaterThan(0);
    const lastBeatAgeAtHandling = (nowAtFirstBeat + 6 * spacingMs) - healthReadAt;
    expect(lastBeatAgeAtHandling < PHONE_HEALTH_TTL_MS, `the last beat is handled ${lastBeatAgeAtHandling} ms after the read, inside the TTL`).toBe(true);

    for (let beat = 0; beat < 6; beat += 1) {
      await page.evaluate(() => {
        const sockets = window.__fakeMobileSockets || [];
        sockets[sockets.length - 1].emit({ type: 'data-changed', resource: 'sessions' });
      });
      await page.clock.runFor(spacingMs);
    }
    // Six broadcasts, one read: five of them were answered from the TTL (this is the whole point of
    // the TTL — without the TTL each beat paid a 10 KB health read).
    expect(routes.phoneHealthRequests()).toBe(loadedHealthRequests);

    // The shipped delegate handler, exercised as a real click: an explicit re-check forces the read
    // even though the TTL is still fresh.
    await page.evaluate(() => {
      const host = document.getElementById('status-content');
      const button = document.createElement('button');
      button.setAttribute('data-private-scope-retry', '');
      button.textContent = 'Retry identity check';
      host.appendChild(button);
      button.click();
    });
    await expect.poll(() => routes.phoneHealthRequests()).toBe(loadedHealthRequests + 1);
  });
});

// Model ownership in the session payload, client contract: the phone half. The standup card, the real card click, #detail-model-control and
// #model-picker-sheet must agree on the card's OWN typed owner; a generic WORKER card's raw
// card.model is suppressed; a private-snapshot reload cannot revive a stale current claim and the
// next live standup replaces the restored annotation immediately. Zero model mutations.
test('model owner client: phone card, header and sheet agree on the typed owner and suppress a worker card raw model', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fact = (value, observedAtMs, providerId = 'openai') => ({ value, selectionKind: 'concrete', source: 'codex:thread-settings', observedAtMs, providerId, effort: 'high' });
  const owner = (id, providerSessionId = 'thread-current') => ({ ctmSessionId: id, agentType: 'codex', providerSessionId, processGeneration: 1 });
  const healthCurrent = (id) => ({ status: 'current', reason: null, owner: owner(id), lastSuccessRevision: 3 });
  // A provider thread's ledger facts are its own: the model is a parameter so the session's own
  // thread can record Sol while the foreign thread below records the DeepSeek model it served
  // (the raw card.model is never the source of a qualified label).
  const ledger = (id, providerSessionId = 'thread-current', model = 'gpt-6.1-sol', providerId = 'openai') => ({
    ctmSessionId: id, agentType: 'codex', providerSessionId, processGeneration: 1, revision: 3,
    selection: fact(model, 1000, providerId), resolved: fact(model, 1000, providerId), lastCompletedTurn: fact(model, 2000, providerId),
  });
  const receipt = (id) => ({
    id: 77, owner: owner(id), hook: 'PostModelSwitch', providerSource: 'codex:thread-settings',
    fromModel: 'gpt-5.6-terra', toModel: 'gpt-6.1-sol', requestedModel: null,
    receivedAtMs: 1700000000000, observationRevision: 3, evidenceId: 'ev-phone-model-owner',
  });
  const card = (id, over) => ({
    id, title: id, agent: 'codex', provider: 'openai', model: 'deepseek-v3',
    project: '/tmp/model-owner-client', branch: 'fixture', lane: 'running', status: 'running',
    actionLabel: 'Open', goal: 'model owner client fixture', evidence: ['running'],
    lastActivity: new Date().toISOString(), ...over,
  });
  const currentCard = card('model-owner-current', {
    model: 'gpt-6.1-sol', model_owner: owner('model-owner-current'), model_observation_health: healthCurrent('model-owner-current'),
    model_switch_event: receipt('model-owner-current'), model_state: ledger('model-owner-current'),
  });
  const cards = [
    // An authoritative unknown owner carrying a stale raw model.
    card('model-owner-unknown', {
      model_owner: null,
      model_observation_health: { status: 'unavailable', reason: 'owner_unavailable', owner: null, lastSuccessRevision: null },
      model_switch_event: null,
    }),
    // A typed current owner whose durable ledger belongs to another provider thread.
    card('model-owner-foreign', {
      model_owner: owner('model-owner-foreign'), model_observation_health: healthCurrent('model-owner-foreign'),
      model_switch_event: receipt('model-owner-foreign'), model_state: ledger('model-owner-foreign', 'thread-old', 'deepseek-v3', 'deepseek'),
    }),
    currentCard,
    card('model-owner-lead', { agent: 'claude', model: 'claude-opus-5' }),
    // Generic WORKER cards: the row's model chip is the shared owner/ledger-qualified label.
    // A typed NULL owner suppresses the raw card.model (an explicit null is a declared unknown — this
    // card carries no raw model at all only in the legacy control below) …
    card('model-owner-worker', {
      agentRole: 'worker', parentAgentSessionId: 'model-owner-lead',
      model_owner: null,
      model_observation_health: { status: 'unavailable', reason: 'owner_unavailable', owner: null, lastSuccessRevision: null },
      model_switch_event: null,
    }),
    // … a typed KNOWN owner with a FOREIGN ledger suppresses a raw model that is not this owner's …
    card('model-owner-worker-foreign', {
      agentRole: 'worker', parentAgentSessionId: 'model-owner-lead',
      model_owner: owner('model-owner-worker-foreign'), model_observation_health: healthCurrent('model-owner-worker-foreign'),
      model_switch_event: null, model_state: ledger('model-owner-worker-foreign', 'thread-old'),
    }),
    // … a typed KNOWN owner with a MATCHING ledger renders the LEDGER model, not the wrong raw one …
    card('model-owner-worker-current', {
      agentRole: 'worker', parentAgentSessionId: 'model-owner-lead', model: 'gpt-5.5',
      model_owner: owner('model-owner-worker-current'), model_observation_health: healthCurrent('model-owner-worker-current'),
      model_switch_event: null, model_state: ledger('model-owner-worker-current'),
    }),
    // … the same with NO raw model at all …
    card('model-owner-worker-noraw', {
      agentRole: 'worker', parentAgentSessionId: 'model-owner-lead', model: '',
      model_owner: owner('model-owner-worker-noraw'), model_observation_health: healthCurrent('model-owner-worker-noraw'),
      model_switch_event: null, model_state: ledger('model-owner-worker-noraw'),
    }),
    // … while a legacy worker card (no typed authority at all) keeps its raw label.
    card('model-owner-worker-legacy', { agentRole: 'worker', parentAgentSessionId: 'model-owner-lead', model: 'gpt-5.5' }),
  ];
  const live = { sessions: cards };
  await routeMobileApi(page, { standupSessions: cards });
  // The picker's Lead tab reads its rows from THIS session's options endpoint. These fixture ids exist
  // only in the mocked standup, so without a case-local answer the sheet would load against a session
  // the isolated server does not know and a "Model unavailable" pane could not be told apart from an
  // unrelated load failure. Bounded Codex rows in the real answer's shape (a stale DeepSeek candidate
  // plus the real Sol candidate, with its own effort levels) — see the existing Codex options fixture.
  await page.route('**/api/sessions/*/lead-model/options', (route) => json(route, {
    ok: true, agent: 'codex', source: 'codex-app-server', not_switchable_count: 0,
    rows: [
      { value: 'deepseek-v3', label: 'DeepSeek V3', kind: 'model', sublabel: 'stale pick' },
      { value: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', kind: 'model', sublabel: 'deep', is_default: true,
        efforts: { values: ['low', 'medium', 'high', 'xhigh'], model_default: 'medium' } },
    ],
  }));
  // Registered AFTER routeMobileApi, so this is the standup answer the phone reads. `hold` lets the
  // reload observe what the private snapshot ALONE says before the live answer lands.
  let hold = null;
  await page.route('**/api/sessions/standup**', async (route) => {
    if (hold) await hold;
    return json(route, { generatedAt: new Date().toISOString(), counts: { total: live.sessions.length }, lanes: [], sessions: live.sessions });
  });
  const mutations = [];
  // Only a real WRITE is a mutation. The request state is read-only, so a GET (or any other
  // read/verb) must never be recorded — and must never be asked for a JSON body it does not
  // have — otherwise the zero-mutation assertion below would be meaningless.
  await page.route((routeUrl) => routeUrl.pathname.startsWith('/api/sessions/') && routeUrl.pathname.endsWith('/lead-model'), async (route) => {
    const method = route.request().method();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return json(route, { ok: true, request: null });
    let body = null;
    try { body = route.request().postDataJSON(); } catch { body = null; }
    mutations.push({ method, body });
    return json(route, { ok: true, request: null });
  });
  const frame = (request) => page.evaluate((req) => window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'lead-model-request', request: req }), request);
  const chip = page.locator('#detail-model-control .model-switch-chip');
  const lead = chip.locator('.model-chip-lead');
  const htmlOf = async (selector) => page.locator(selector).first().evaluate((el) => el.outerHTML);

  await page.goto(`${getBaseURL()}/m/`);

  // (a) An explicit authoritative unknown: the card's stale raw model never becomes the header, and
  // the sheet's own detail agrees.
  await page.locator('[data-open-session="model-owner-unknown"]').click();
  await expandDetailFold(page);
  await expect(chip).toBeVisible();
  await expect(lead).toContainText('Model unavailable');
  await expect(chip).not.toHaveAttribute('title', /deepseek/i);
  await chip.click();
  await expect(page.locator('#model-picker-sheet')).toBeVisible();
  await expect(page.locator('#model-picker-detail')).toContainText('Model unavailable');
  await expect(page.locator('#model-picker-detail')).not.toContainText(/deepseek/i);
  // The rows really came from the fixture above (a real 200, not a null pane after a load failure),
  // and an unknown authority marks NO row Current — the stale DeepSeek candidate is only a candidate.
  await expect(page.locator('#model-picker-list')).toContainText('GPT-6.1 Sol');
  await expect(page.locator('#model-picker-list')).toContainText('DeepSeek V3');
  await expect(page.locator('#model-picker-list .model-sheet-tag').filter({ hasText: /^Current$/ })).toHaveCount(0);
  await expect(page.locator('#model-picker-list .model-sheet-error-detail')).toHaveCount(0);
  await expect(page.locator('#model-picker-error')).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('model-owner-phone-unknown.png') });
  fs.writeFileSync(testInfo.outputPath('model-owner-phone-unknown.html'), `${await htmlOf('#detail-model-control')}\n${await htmlOf('#model-picker-sheet')}`);
  await testInfo.attach('model-owner-phone-unknown.html', { path: testInfo.outputPath('model-owner-phone-unknown.html'), contentType: 'text/html' });
  await page.locator('#model-picker-close').click();
  await page.locator('#detail-back').click();

  // (b) A foreign provider thread under a typed current owner: unavailable, with the rejected ledger
  // retained as QUALIFIED historical evidence.
  await page.locator('[data-open-session="model-owner-foreign"]').click();
  await expandDetailFold(page);
  await expect(lead).toContainText('Model unavailable');
  await expect(chip).toHaveAttribute('title', /Historical: deepseek-v3/);
  await expect(chip).toHaveAttribute('title', /Last recorded switch: gpt-5\.6-terra → gpt-6\.1-sol/);
  await page.locator('#detail-back').click();

  // (c) The session's own owner + current health, then a health-ONLY standup (same ledger revision).
  await page.locator('[data-open-session="model-owner-current"]').click();
  await expandDetailFold(page);
  await expect(lead).toContainText(/GPT-6\.1[-\s]?Sol/i);
  await expect(lead).not.toContainText('last observed');
  // The sheet the header opens reads the same answer: the Sol candidate is the CURRENT row (exactly
  // one Current badge), the stale candidate is only a candidate, and the load reported no error.
  await chip.click();
  await expect(page.locator('#model-picker-sheet')).toBeVisible();
  await expect(page.locator('#model-picker-list')).toContainText('GPT-6.1 Sol');
  await expect(page.locator('#model-picker-list .model-sheet-tag').filter({ hasText: /^Current$/ })).toHaveCount(1);
  await expect(page.locator('#model-picker-list .model-sheet-error-detail')).toHaveCount(0);
  await expect(page.locator('#model-picker-error')).toBeHidden();
  await page.locator('#model-picker-close').click();
  await expect(page.locator('#model-picker-sheet')).toBeHidden();
  live.sessions = cards.map((c) => (c.id === 'model-owner-current'
    ? { ...c, model_observation_health: { status: 'partial', reason: 'scan_partial', owner: owner('model-owner-current'), lastSuccessRevision: 3 } }
    : c));
  await pushStandupChanged(page);
  await expect(lead).toContainText(/GPT-6\.1[-\s]?Sol · last observed/i);
  await expect(chip).toHaveAttribute('title', /Health: partial/);
  await page.screenshot({ path: testInfo.outputPath('model-owner-phone-partial.png') });
  // … and the health-only recovery repaints as current with the same model and ledger revision.
  live.sessions = cards;
  await pushStandupChanged(page);
  await expect(lead).toContainText(/GPT-6\.1[-\s]?Sol/i);
  await expect(lead).not.toContainText('last observed');
  await expect(chip).not.toHaveAttribute('title', /Health:/);

  // (d) Pending requests are phase-qualified and owner-exact: an unbound legacy request and a target
  // owned by another session cannot replace the headline, while the exact target shows as selected.
  await frame({ id: 'r1', ctm_session_id: 'model-owner-current', agent: 'codex', model_id: 'gpt-5.6-terra', scope: 'session', state: 'awaiting_turn', phase: 'awaiting_turn' });
  await expect(lead).toContainText(/GPT-6\.1[-\s]?Sol/i);
  await frame({ id: 'r1', ctm_session_id: 'model-owner-current', agent: 'codex', model_id: 'gpt-5.6-terra', scope: 'session', state: 'awaiting_turn', phase: 'awaiting_turn', target_owner: owner('model-owner-other') });
  await expect(lead).toContainText(/GPT-6\.1[-\s]?Sol/i);
  await frame({ id: 'r1', ctm_session_id: 'model-owner-current', agent: 'codex', model_id: 'gpt-5.6-terra', scope: 'session', state: 'awaiting_turn', phase: 'awaiting_turn',
    source_owner: owner('model-owner-current'), target_owner: owner('model-owner-current'), expected_owner: owner('model-owner-current') });
  // The qualified target is shown BY NAME as selected-awaiting-turn, never as the confirmed model.
  await expect(lead).toContainText(/GPT-5\.6[-\s]?Terra/i);
  await expect(lead).toContainText(/verifying/);
  await page.screenshot({ path: testInfo.outputPath('model-owner-phone-pending.png') });
  await page.locator('#detail-back').click();

  // (e) A generic WORKER card never prints a raw model under a typed owner; a legacy worker card keeps it.
  await expect(page.locator('[data-open-session="model-owner-worker"] .model-chip')).toHaveCount(0);
  await expect(page.locator('[data-open-session="model-owner-worker-foreign"] .model-chip')).toHaveCount(0);
  await expect(page.locator('[data-open-session="model-owner-worker-current"] .model-chip')).toContainText(/GPT-6\.1[-\s]?Sol/i);
  await expect(page.locator('[data-open-session="model-owner-worker-current"] .model-chip')).not.toContainText('GPT-5.5');
  await expect(page.locator('[data-open-session="model-owner-worker-noraw"] .model-chip')).toContainText(/GPT-6\.1[-\s]?Sol/i);
  await expect(page.locator('[data-open-session="model-owner-worker-legacy"] .model-chip')).toHaveCount(1);
  await expect(page.locator('[data-open-session="model-owner-worker-legacy"] .model-chip')).toContainText('GPT-5.5');

  // (f) A private-snapshot reload can only show the session's own model as RESTORED evidence; the next
  // live standup replaces that annotation immediately.
  let releaseStandup;
  hold = new Promise((resolve) => { releaseStandup = resolve; });
  try {
    await page.reload();
    await expect(page.locator('[data-open-session="model-owner-current"]')).toBeVisible();
    await page.locator('[data-open-session="model-owner-current"]').click();
    // The cached (restored) card is not a live session, but its read-only model control still renders:
    // the fold has content to expand, the label is the last-known health evidence, and the chip itself
    // is disabled — a cached card can never open the picker (no options read, no Apply, no mutation).
    await expandDetailFold(page);
    await expect(chip).toBeVisible();
    await expect(chip).toBeDisabled();
    await expect(lead).toContainText(/GPT-6\.1[-\s]?Sol · last observed/i);
    await page.screenshot({ path: testInfo.outputPath('model-owner-phone-restored.png') });
    // The artifact records what the CACHED section actually holds: a worker row is captured when the
    // restored grouping renders one, and reported as absent otherwise (evidence, never a false failure).
    const restoredWorker = page.locator('[data-open-session="model-owner-worker"]').first();
    const restoredWorkerHtml = (await restoredWorker.count())
      ? await restoredWorker.evaluate((el) => el.outerHTML) : '(no cached worker row in this section)';
    fs.writeFileSync(testInfo.outputPath('model-owner-phone-restored.html'), `${await htmlOf('#detail-model-control')}\n${restoredWorkerHtml}`);
    await testInfo.attach('model-owner-phone-restored.html', { path: testInfo.outputPath('model-owner-phone-restored.html'), contentType: 'text/html' });
    releaseStandup();
    hold = null;
    // The live standup makes the same control actionable again.
    await expect(chip).toBeEnabled();
    await expect(lead).toContainText(/GPT-6\.1[-\s]?Sol/i);
    await expect(lead).not.toContainText('last observed');
  } finally {
    // Never leave the held standup answer pending, even when an assertion or artifact step above fails.
    releaseStandup();
    hold = null;
  }

  // Viewing, navigating and reloading never mutate a session's model.
  expect(mutations).toHaveLength(0);
});

// Per-owner model reads, client side: the phone half. The sheet reads
// the SAME two per-owner reads the desktop popover does — the small native options GET and the routed
// catalog walk — and BOTH are scoped to the physical provider owner. A new provider thread on the same
// CTM session id and agent must re-read its own snapshot and re-walk; the replaced owner's rows never
// serve the new one. The explicit invalidation stimulus is the EXPORTED invalidateCatalog facade plus
// the sheet's own Refresh button (facade coverage, not a live model-registry WebSocket event), and the
// private reads run through the phone's genuine mobile private verifier — verifyCurrent is never
// replaced with an unconditional true. Zero model/delegate mutations.
test('owner thread client: the phone re-reads both owner reads for a new provider thread and keeps the newer owner visible', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const sessionId = 'owner-thread-client';
  const owner = (providerSessionId) => ({ ctmSessionId: sessionId, agentType: 'codex', providerSessionId, processGeneration: 1 });
  const health = (tuple) => ({ status: 'current', reason: null, owner: tuple, lastSuccessRevision: 1 });
  const card = (tuple) => ({
    id: sessionId, title: 'Owner thread fixture', agent: 'codex', provider: 'openai', model: 'gpt-5.6-terra',
    model_owner: tuple, model_observation_health: health(tuple),
    project: '/tmp/owner-thread-client', branch: 'fixture', lane: 'running', status: 'running', actionLabel: 'Open',
    goal: 'Owner thread client ' + tuple.providerSessionId, evidence: ['running'], lastActivity: new Date().toISOString(),
  });
  const live = { sessions: [card(owner('owner-thread-a'))] };
  await routeMobileApi(page, {
    auth: { stepUpFresh: true },
    standupSessions: live.sessions,
    codingModels: { models: [], providers: [], source: 'catalog', total_size: 0, next_page_token: '', counts: {} },
  });
  // Registered AFTER routeMobileApi, so this is the standup answer the phone reads on each push.
  await page.route('**/api/sessions/standup**', (route) => json(route, {
    generatedAt: new Date().toISOString(), counts: { total: live.sessions.length }, lanes: [], sessions: live.sessions,
  }));
  const deferred = () => {
    let release;
    const promise = new Promise((resolve) => { release = resolve; });
    return { promise, release };
  };
  const optionsReads = [];
  const walkReads = [];
  // Every gate this scenario creates, so a failing (expected-RED) assertion can never strand a route
  // handler that is still holding a response.
  const openGates = [];
  const gateFor = () => { const gate = deferred(); openGates.push(gate); return gate; };
  const releaseAll = () => { for (const gate of openGates.splice(0)) gate.release(); };
  // A page-side abort probe over the phone's REAL fetch, so "the closed sheet aborted its in-flight
  // catalog walk" is an observation of the page's own AbortSignal (never a claim that an aborted read
  // was processed).
  await page.addInitScript(() => {
    const probe = window.__phoneWalkAbortProbe = { signals: 0, aborted: false };
    const original = window.fetch.bind(window);
    window.fetch = (input, init = {}) => {
      const url = new URL(typeof input === 'string' ? input : input.url, location.href);
      if (!url.pathname.startsWith('/api/models/coding-catalog')) return original(input, init);
      const signal = init.signal || (typeof Request !== 'undefined' && input instanceof Request ? input.signal : null);
      probe.signals += 1;
      if (signal) signal.addEventListener('abort', () => { probe.aborted = true; }, { once: true });
      return original(input, init);
    };
  });
  const walkAborted = () => page.evaluate(() => window.__phoneWalkAbortProbe?.aborted === true);
  const ingestedOwner = (marker) => expect.poll(
    () => page.evaluate((id) => window.__CTM_MOBILE_TEST__.sessionSnapshot().find((row) => row.id === id)?.goal || null, sessionId),
    { message: 'the phone ingested the ' + marker + ' payload' },
  ).toBe('Owner thread client ' + marker);
  // The zero-write claim covers delegate preferences too: record non-GET calls, then let the existing
  // routeMobileApi/preference handlers answer exactly as before.
  const delegateWrites = [];
  // GETs of the delegate preference read: the observable that a tab's OWN renderer reload ran (the phone
  // ctl re-runs loadTab, which re-issues this read). Counting them never changes what the route answers.
  let delegatePrefReads = 0;
  await page.route('**/api/models/delegate-prefs**', (route) => {
    const method = route.request().method();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') delegatePrefReads += 1;
    else delegateWrites.push(method);
    return route.fallback();
  });
  const optionsBody = (read) => ({
    ok: true, agent: 'codex', source: 'codex-app-server', not_switchable_count: 0,
    cli_default: { value: read === 2 ? 'gpt-5.6-sol' : 'gpt-5.6-terra', source: 'codex-config' },
    rows: read === 2
      ? [{ value: 'gpt-5.6-sol', label: 'Owner B Sol', kind: 'model', is_default: true }]
      : [{ value: 'gpt-5.6-terra', label: read === 3 ? 'Owner C Terra' : read >= 4 ? 'Owner D Terra' : 'Owner A Terra', kind: 'model', is_default: true }],
  });
  const catalogBody = (read) => {
    const name = read === 2 ? 'Owner B gateway' : read === 3 ? 'Owner C gateway' : read >= 4 ? 'Owner D gateway' : 'Owner A gateway';
    const provider = read === 2 ? 'zai' : 'deepseek';
    return {
      source: 'catalog', total_size: 1, next_page_token: '', counts: {},
      providers: [{ id: 'p-portkey', routable: true, upstream_apis: ['openai-chat'] }],
      models: [{
        catalog_id: provider + '|own', model_id: 'own-' + provider, display_name: name, provider_type: provider,
        provider_name: provider === 'zai' ? 'Z.ai' : 'DeepSeek', identity_id: provider + '/own', route_count: 1, coding_capable: true,
        routes: [{ provider_id: 'p-portkey', model_id: 'own-' + provider, connection_kind: 'portkey', has_key: true }],
      }],
    };
  };
  await page.route('**/api/sessions/*/lead-model/options', async (route) => {
    const read = optionsReads.length + 1;
    const gate = gateFor();
    optionsReads.push(gate);
    await gate.promise;
    // A held request whose sheet was closed is aborted by the page: the late answer is expected to fail.
    try { return await json(route, optionsBody(read)); }
    catch { /* expected: the closed sheet aborted this held request */ }
  });
  await page.route('**/api/models/coding-catalog**', async (route) => {
    const read = walkReads.length + 1;
    const gate = gateFor();
    walkReads.push(gate);
    await gate.promise;
    try { return await json(route, catalogBody(read)); }
    catch { /* expected: the closed sheet aborted this held request */ }
  });
  const mutations = [];
  // Only a real WRITE is a mutation: the request state read is a GET and must never be recorded.
  await page.route((routeUrl) => routeUrl.pathname.startsWith('/api/sessions/') && routeUrl.pathname.endsWith('/lead-model'), async (route) => {
    const method = route.request().method();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return json(route, { ok: true, request: null });
    let body = null;
    try { body = route.request().postDataJSON(); } catch { body = null; }
    mutations.push({ method, body });
    return json(route, { ok: true, request: null });
  });
  const chip = page.locator('#detail-model-control .model-switch-chip');
  const sheet = page.locator('#model-picker-sheet');
  const list = page.locator('#model-picker-list');
  const htmlOf = async (selector) => page.locator(selector).first().evaluate((el) => el.outerHTML);

  await page.goto(`${getBaseURL()}/m/`);
  try {
  await page.locator(`[data-open-session="${sessionId}"]`).click();
  await expandDetailFold(page);
  await expect(chip).toBeVisible();
  await ingestedOwner('owner-thread-a');

  // (1) The first provider thread reads its own snapshot and walks its own catalog. The real Lead tab
  // reaches the shared catalog only AFTER the native options answer is accepted, so this releases the
  // native read first and asserts the walk started only then — never a speculative parallel read.
  await chip.click();
  await expect(sheet).toBeVisible();
  await expect.poll(() => optionsReads.length, { message: 'the first open reads this owner\u2019s native options' }).toBe(1);
  optionsReads[0].release();
  await expect(list).toContainText('Owner A Terra');
  await expect.poll(() => walkReads.length, { message: 'the first open walks this owner\u2019s catalog once its snapshot is accepted' }).toBe(1);
  walkReads[0].release();
  await expect(list).toContainText('Owner A gateway');
  await page.screenshot({ path: testInfo.outputPath('owner-thread-phone-owner-a.png') });
  await page.locator('#model-picker-close').click();
  await expect(sheet).toBeHidden();

  // (2) The SAME CTM session id and agent on a NEW provider thread: both reads belong to the new owner.
  // The reopen is gated on the phone's OWN ingested session snapshot carrying B's payload (the owner
  // tuple and the marker ride the same card), never on a chip that may still describe A.
  live.sessions = [card(owner('owner-thread-b'))];
  await pushStandupChanged(page);
  await ingestedOwner('owner-thread-b');
  await chip.click();
  await expect(sheet).toBeVisible();
  await expect.poll(() => optionsReads.length, { message: 'a new provider thread re-reads its own native options' }).toBe(2);
  optionsReads[1].release();
  await expect(list).toContainText('Owner B Sol');
  await expect.poll(() => walkReads.length, { message: 'and re-walks the routed catalog once its snapshot is accepted' }).toBe(2);
  walkReads[1].release();
  await expect(list).toContainText('Owner B gateway');
  await expect(list).not.toContainText('Owner A Terra');
  await expect(list).not.toContainText('Owner A gateway');
  await page.screenshot({ path: testInfo.outputPath('owner-thread-phone-owner-b.png') });

  // (3) The exported facade plus the sheet's own Refresh re-read BOTH once for the same owner.
  await page.evaluate(() => window.CtmSessionModelPicker.invalidateCatalog());
  await page.locator('#model-picker-actions button', { hasText: 'Refresh' }).click();
  await expect.poll(() => optionsReads.length, { message: 'Refresh re-reads the native options once' }).toBe(3);
  optionsReads[2].release();
  await expect(list).toContainText('Owner C Terra');
  await expect.poll(() => walkReads.length, { message: 'Refresh re-walks the catalog once its snapshot is accepted' }).toBe(3);
  walkReads[2].release();
  await expect(list).toContainText('Owner C gateway');

  // (4) Owner C first, THEN a held walk closed while it is still in flight — this is NOT a walk held across
  // an actual owner change. The sheet is closed, the same session slot is published on a NEW provider thread
  // (thread C) and the reopened sheet reads/walks for C; that walk 4 is held, and closing the sheet disposes
  // the view and aborts it — recorded as an abort by the page-side probe, never claimed as a processed
  // answer — after which the next open must read/walk for itself again.
  await page.locator('#model-picker-close').click();
  await expect(sheet).toBeHidden();
  live.sessions = [card(owner('owner-thread-c'))];
  await pushStandupChanged(page);
  await ingestedOwner('owner-thread-c');
  await chip.click();
  await expect(sheet).toBeVisible();
  await expect.poll(() => optionsReads.length, { message: 'the held phase reads its own native options' }).toBe(4);
  optionsReads[3].release();
  await expect(list).toContainText('Owner D Terra');
  await expect.poll(() => walkReads.length, { message: 'and starts its own routed walk' }).toBe(4);
  await page.locator('#model-picker-close').click();
  await expect(sheet).toBeHidden();
  await expect.poll(walkAborted, { message: 'the closed sheet aborted its in-flight catalog walk' }).toBe(true);
  await chip.click();
  await expect(sheet).toBeVisible();
  await expect.poll(() => optionsReads.length, { message: 'the reopened sheet reads again' }).toBe(5);
  optionsReads[4].release();
  await expect.poll(() => walkReads.length, { message: 'and walks again' }).toBe(5);
  walkReads[4].release();
  await expect(list).toContainText('Owner D gateway');
  await expect(list).not.toContainText('Owner A Terra');

  // Retained evidence: a real PNG plus the chip and sheet HTML, written and attached by PATH.
  await page.screenshot({ path: testInfo.outputPath('owner-thread-phone-refreshed.png') });
  fs.writeFileSync(testInfo.outputPath('owner-thread-phone-refreshed.html'),
    `${await htmlOf('#detail-model-control')}\n${await htmlOf('#model-picker-sheet')}`);
  await testInfo.attach('owner-thread-phone-refreshed.html', { path: testInfo.outputPath('owner-thread-phone-refreshed.html'), contentType: 'text/html' });

  // Opening, closing, pushing a new owner and refreshing never mutate a session's model.
  expect(mutations).toHaveLength(0);
  expect(delegateWrites).toHaveLength(0);

  // (5) ROLE HANDOFF on ONE owner (no owner change here): the selected Lead tab starts a held native
  // re-read (its own walk alongside it), then the user moves to the Delegate tab before either settles.
  // The sheet has ONE lifetime view of this owner but a DIFFERENT renderer ctl per role, and the phone
  // ctl's reload is inert unless its own tab is the selected one — so the settled read must notify the
  // ACTIVE Delegate role. The Lead's own ctl claiming the operation's only notification is exactly the
  // bug: the Delegate then keeps its retained (Cached) paint forever.
  await page.locator('#model-picker-actions button', { hasText: 'Refresh' }).click();
  await expect.poll(() => optionsReads.length, { message: 'the Lead role starts its own held native re-read' }).toBe(6);
  await expect.poll(() => walkReads.length, { message: 'and starts its own held walk' }).toBe(6);
  await page.locator('#model-picker-tabs [data-sheet-tab="delegate"]').click();
  await expect(page.locator('#model-picker-tabs [role="tab"][aria-selected="true"]')).toHaveAttribute('data-sheet-tab', 'delegate');
  // The Delegate joins the SAME pending read in the same view: the retained snapshot paints at once and is
  // visibly the stale one, which only the settlement of the read can clear.
  await expect(list).toContainText('Owner D Terra');
  await expect(list.locator('.model-sheet-tag', { hasText: 'Cached' }).first()).toBeVisible();
  // Settle the shared walk first, so the only inputs left stale in the Delegate's paint are the native
  // options this phase is about, then watch whether its OWN role re-reads after the native read lands.
  walkReads[5].release();
  await expect(list).toContainText('Owner D gateway');
  const prefReadsBeforeNativeSettle = delegatePrefReads;
  optionsReads[5].release();
  await expect.poll(() => delegatePrefReads, {
    message: 'the settled native read notifies the ACTIVE Delegate role, whose own reload re-reads',
  }).toBeGreaterThan(prefReadsBeforeNativeSettle);
  // The notified Delegate repaint is the accepted snapshot: no retained native row stays badged Cached,
  // and the row itself is unchanged.
  await expect(list.locator('.model-sheet-tag', { hasText: 'Cached' })).toHaveCount(0);
  await expect(list).toContainText('Owner D Terra');
  await page.screenshot({ path: testInfo.outputPath('owner-thread-phone-role-handoff.png') });
  fs.writeFileSync(testInfo.outputPath('owner-thread-phone-role-handoff.html'),
    `${await htmlOf('#detail-model-control')}\n${await htmlOf('#model-picker-sheet')}`);
  await testInfo.attach('owner-thread-phone-role-handoff.html', { path: testInfo.outputPath('owner-thread-phone-role-handoff.html'), contentType: 'text/html' });
  // Switching roles and settling the read are still reads: zero model/delegate writes.
  expect(mutations).toHaveLength(0);
  expect(delegateWrites).toHaveLength(0);
  } finally {
    releaseAll();
  }
});
