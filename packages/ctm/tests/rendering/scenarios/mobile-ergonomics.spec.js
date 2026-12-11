// @ts-check
// Phone ergonomics: 44 px targets, 12 px text floor, back gesture, skeleton, toast. Viewport 390x844.
// The API mock below is copied from mobile-home-layout.spec.js (routeMobileApi); only the standup feed varies.

const { test, expect } = require('@playwright/test');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
const { fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
installRenderIsolation(test);

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

// The session header folds the model chip and session actions behind the meta line
// (detail-fold.js). Specs that assert on the Dismiss button must expand the fold
// first; a no-op when it is already open.
async function expandDetailFold(page) {
  const toggle = page.locator('#detail-meta-toggle');
  await expect(toggle).toBeEnabled();
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  await expect(page.locator('#detail-fold')).toBeVisible();
}

// The machines card keeps everything but its three always-visible rows inside collapsed <details>
// sections, by design and on BOTH surfaces: one card per machine, three always-visible rows, and
// everything else moved behaviour-unchanged into collapsed <details> sections, with the
// Internet-access fact
// placed in Access and phone-equals-desktop making the phone card the same card. Only a pending
// access ask opens a section on its own. A spec that asserts on something inside one opens it first,
// exactly as the operator does — a no-op when it is already open.
async function openMachineSection(page, cardSelector, key) {
  const section = page.locator(`${cardSelector} details[data-section="${key}"]`);
  await expect(section).toHaveCount(1);
  if (!(await section.evaluate((el) => el.open))) await section.locator(':scope > summary').click();
  await expect(section).toHaveAttribute('open', '');
  return section;
}

// The phone code review is reached from the More tab's Review browse (more.js):
// it lists GET /api/reviews/tracked-projects, then each project button calls
// openReview({ project, base: '--vs-main' }). Both APIs are mocked so the browse
// renders hermetically; `project` mirrors more.js's { path } row shape.
async function openReviewFromMore(page, project = { name: 'review', path: '/Users/example-test/ws/project/review' }) {
  await page.route('**/api/reviews/tracked-projects', (route) => json(route, { projects: [project] }));
  await page.route('**/api/reviews/documents**', (route) => json(route, { documents: [] }));
  await page.locator('[data-tab="more"]').click();
  await page.locator('#more-review-btn').click();
  await page.locator('#more-content [data-review-project]').first().click();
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
  await page.addInitScript(() => {
    window.__CTM_MOBILE_TEST_DISABLE_SW = true;
  });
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
  await page.route('**/api/auth/me', (route) => {
    authRequests += 1;
    if (options.authMeHandler) return options.authMeHandler(route, { requestNumber: authRequests });
    if (options.authError) {
      return json(route, options.authError.body || { error: 'unauthorized' }, options.authError.status || 401);
    }
    if (options.authDelayMs) {
      return new Promise((resolve) => setTimeout(resolve, options.authDelayMs)).then(() => json(route, {
        auth: { ...authPayload, stepUpFresh },
      }));
    }
    return json(route, {
      auth: { ...authPayload, stepUpFresh },
    });
  });
  // The phone's private scope proves itself with ONE atomic /api/auth/identity read, so
  // that read must carry the same stubbed phone principal as /api/auth/me above, or the scope binds the
  // real server's loopback identity, never matches the phone lease and the page never renders (all
  // cases timed out at 1.0 m). The manifest half is the real server's (asked without If-None-Match so
  // the answer always has a body).
  await page.route('**/api/auth/identity', async (route) => {
    if (options.authError) {
      return json(route, options.authError.body || { error: 'unauthorized' }, options.authError.status || 401);
    }
    if (options.authDelayMs) await new Promise((resolve) => setTimeout(resolve, options.authDelayMs));
    const headers = { ...route.request().headers() };
    delete headers['if-none-match'];
    let real;
    try {
      real = await route.fetch({ headers });
    } catch (error) {
      // The test may end while this read is in flight; the page is gone and there is nothing to answer.
      if (/Target page, context or browser has been closed/.test(String(error && error.message))) return undefined; /* expected: teardown raced an in-flight identity read */
      throw error;
    }
    if (!real.ok()) return route.fulfill({ response: real });
    const body = await real.json();
    return json(route, { ...body, auth: { ...authPayload, stepUpFresh } });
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
    if (options.remoteStatusDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.remoteStatusDelayMs));
    }
    return json(route, remoteStatusPayload);
  });
  await page.route('**/api/phone/health', async (route) => {
    if (options.phoneHealthHandler) {
      return options.phoneHealthHandler(route, { auth: authPayload, remote: remoteStatusPayload });
    }
    const origin = new URL(route.request().url()).origin;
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
  await page.route('**/api/projects', (route) => json(route, [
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
      { role: 'user', text: 'Please implement the phone access UI.', timestamp: new Date().toISOString() },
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
  await page.route('**/api/sessions/*/pin', async (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').slice(-2, -1)[0] || '');
    let body = {};
    try { body = JSON.parse(route.request().postData() || '{}'); } catch {}
    if (typeof options.onPin === 'function') return options.onPin(route, { id, body });
    return json(route, { ok: true, sessionId: id, pinned: body.pinned === true });
  });
  await page.route((routeUrl) => routeUrl.pathname.startsWith('/api/queue-draft/'), async (route) => {
    const request = route.request();
    if (request.method() === 'GET') {
      return json(route, options.queueDraft || { mode: 'manual', items: [] });
    }
    if (request.method() === 'PUT') {
      const payload = JSON.parse(request.postData() || '{}');
      queueDraftPayloads.push(payload);
      return json(route, { ok: true, ...payload });
    }
    return json(route, { ok: true });
  });
  await page.route((routeUrl) => routeUrl.pathname === '/api/queues', async (route) => {
    const payload = JSON.parse(route.request().postData() || '{}');
    queueCreatePayloads.push(payload);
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

const NOW = Date.now();
const ago = (ms) => new Date(NOW - ms).toISOString();

function card(id, bucketKind, extra = {}) {
  const base = {
    id,
    title: `${bucketKind} ${id}`,
    agent: 'claude',
    provider: 'anthropic',
    project: '/Users/example-test/ws/project/project-a',
    cwd: '/Users/example-test/ws/project/project-a',
    actionLabel: 'Open',
    goal: 'A goal that must not render on the row.',
    lastActivity: ago(60_000),
  };
  if (bucketKind === 'running') return { ...base, status: 'running', terminalLive: true, lastAgentOutputAt: ago(5_000), ...extra };
  if (bucketKind === 'needs_you') return { ...base, status: 'waiting_input', terminalLive: true, waitingForInputAt: ago(30_000), ...extra };
  if (bucketKind === 'recent') return { ...base, status: 'idle', terminalLive: true, lastActivity: ago(3_600_000), ...extra };
  return { ...base, status: 'idle', lifecycleState: 'deferred', restoreDeferred: true, terminalLive: false, lastActivity: ago(5 * 86_400_000), ...extra };
}

function fixture(inactive = 62) {
  return [
    card('run-1', 'running'),
    card('run-2', 'running'),
    card('need-1', 'needs_you', { worktreeStatus: { branch: 'feature/x', dirtyFiles: 2, unmergedCommits: 1 } }),
    ...Array.from({ length: 4 }, (_, i) => card(`rec-${i + 1}`, 'recent')),
    ...Array.from({ length: inactive }, (_, i) => card(`ina-${String(i + 1).padStart(3, '0')}`, 'inactive', { lastActivity: ago((i + 3) * 86_400_000 / 4) })),
  ];
}

async function openHome(page, standupSessions, options = {}) {
  await page.setViewportSize({ width: 390, height: 844 });
  const api = await routeMobileApi(page, { standupSessions, ...options });
  await page.goto(`${getBaseURL()}/m/`);
  await expect(page.locator('#status-content .section-block').first()).toBeVisible();
  return api;
}

// Collects every visible interactive element and every visible text-bearing element under `rootSelector`.
async function audit(page, rootSelectors) {
  return page.evaluate((roots) => {
    const visible = (el) => {
      if (!el.getClientRects().length) return false;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') return false;
      for (let n = el; n && n !== document.body; n = n.parentElement) {
        if (n.hidden || getComputedStyle(n).display === 'none' || n.getAttribute('aria-hidden') === 'true') return false;
      }
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const srOnly = (el) => !!el.closest('.sr-only, .file-picker-input');
    const inRoots = (el) => roots.some((sel) => Array.from(document.querySelectorAll(sel)).some((root) => root.contains(el)));
    const describe = (el) => `${el.tagName.toLowerCase()}.${String(el.className).trim().replace(/\s+/g, '.')} "${(el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 30)}"`;
    const small = [];
    for (const el of document.querySelectorAll('button, a, select, [role=button]')) {
      if (!inRoots(el) || srOnly(el) || !visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 43.5 || r.height < 43.5) small.push(`${describe(el)} ${r.width.toFixed(1)}x${r.height.toFixed(1)}`);
    }
    const tiny = [];
    for (const el of document.querySelectorAll('body *')) {
      if (!inRoots(el) || srOnly(el) || !visible(el)) continue;
      const hasText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim());
      if (!hasText) continue;
      const fs = parseFloat(getComputedStyle(el).fontSize);
      if (fs < 12) tiny.push(`${describe(el)} ${fs}px`);
    }
    return { small, tiny };
  }, rootSelectors);
}

const CHROME = ['.app-topbar', '#app-main', '.bottom-nav'];

test.describe('Phone ergonomics', () => {
  // Drain identity route handlers before Playwright disposes their API responses.
  test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'wait' }); });

  test('targets >= 44x44 and text >= 12px on Status, a session screen and More', async ({ page }) => {
    await page.route('**/api/access/status', (route) => json(route, { availability: 'missing' }));
    await page.route(/\/api\/machines(?:\?.*)?$/, (route) => json(route, {
      machines: [],
      selfHub: { instanceId: 'phone-ergonomics-self', hub: {
        configured: false, enabled: false, revision: 0, state: 'unconfigured',
        historyMode: 'existing', coordinatorIds: [], capabilities: ['hub-role-v1'],
        observed: { state: 'unconfigured', ready: false, reason: 'Not configured', observedAt: 1 },
      } },
    }));
    await page.route(/\/api\/host\/stats(?:\?.*)?$/, (route) => json(route, {
      ok: true, instanceId: 'phone-ergonomics-self', latest: null, samples: [],
    }));
    await page.route(/\/api\/machine-self(?:\?.*)?$/, (route) => json(route, {
      instanceId: 'phone-ergonomics-self', self: { displayName: 'This machine', favorite: 0, hidden: 0 },
    }));
    await openHome(page, fixture(3));
    await page.locator('[data-home-inactive-toggle]').click();
    await expect(page.locator('#status-content .session-row')).toHaveCount(10);
    const status = await audit(page, CHROME);
    expect.soft(status.small, `Status targets under 44 px:\n${status.small.join('\n')}`).toEqual([]);
    expect.soft(status.tiny, `Status text under 12 px:\n${status.tiny.join('\n')}`).toEqual([]);

    await page.locator('.session-row[data-open-session="need-1"]').click();
    await expandDetailFold(page);
    await expect(page.locator('#detail-session-actions [data-detail-dismiss]')).toBeVisible();
    const detail = await audit(page, ['#detail-view']);
    expect.soft(detail.small, `Session screen targets under 44 px:\n${detail.small.join('\n')}`).toEqual([]);
    expect.soft(detail.tiny, `Session screen text under 12 px:\n${detail.tiny.join('\n')}`).toEqual([]);
    // The composer's action menu is part of the session screen.
    await page.locator('#detail-send').click({ position: { x: 5, y: 5 } }).catch(() => {});
    await page.evaluate(() => { const m = document.querySelector('#send-menu'); if (m) m.hidden = false; });
    const menu = await audit(page, ['#detail-view']);
    expect.soft(menu.small, `Session action menu targets under 44 px:\n${menu.small.join('\n')}`).toEqual([]);
    expect.soft(menu.tiny, `Session action menu text under 12 px:\n${menu.tiny.join('\n')}`).toEqual([]);
    await page.evaluate(() => { const m = document.querySelector('#send-menu'); if (m) m.hidden = true; });
    await page.locator('#detail-back').click();

    await page.locator('[data-tab="more"]').click();
    await expect(page.locator('body[data-mobile-tab="more"]')).toHaveCount(1);
    await expect(page.locator('#more-content > *').first()).toBeVisible();
    // The Internet-access fact lives in the card's collapsed Access section, so open it.
    await openMachineSection(page, '#phone-machines-card .mp-self', 'access');
    const diagnostics = page.locator('#phone-machines-card .mp-self [data-net-scope="self"] dd > a');
    await expect(diagnostics).toBeVisible();
    await expect(diagnostics).toHaveText('Check diagnostics');
    await expect(diagnostics).toHaveAttribute('href', '/index.html#setup&tab=diagnostics');
    let target;
    await expect.poll(async () => {
      target = await diagnostics.evaluate((link) => {
        const bounds = link.getBoundingClientRect();
        const style = getComputedStyle(link);
        return { connected: link.isConnected, width: bounds.width, height: bounds.height, display: style.display,
          minWidth: style.minWidth, minHeight: style.minHeight, href: link.getAttribute('href') };
      });
      return target.connected && target.width >= 43.5 && target.height >= 43.5;
    }).toBe(true);
    console.log('[phone-access-target]', JSON.stringify(target));
    await test.info().attach('phone-access-diagnostics-target', {
      contentType: 'application/json', body: JSON.stringify(target, null, 2),
    });
    // The hub role panel paints into the card's Data & role section, collapsed like the rest.
    await openMachineSection(page, '#phone-machines-card .mp-self', 'role');
    const hubPill = page.locator('#phone-machines-card .mp-self .machine-hub-pill-muted');
    await expect(hubPill).toBeVisible();
    await expect(hubPill).toHaveText('Not configured'); // the fixture's own plain reason, never "Unconfigured"
    const pill = await hubPill.evaluate((node) => ({
      text: node.textContent, classes: node.className, fontSize: getComputedStyle(node).fontSize,
    }));
    await test.info().attach('machine-hub-unconfigured-pill', {
      contentType: 'application/json', body: JSON.stringify(pill, null, 2),
    });
    // The card's history sparklines paint from the app's own async /api/host/stats read, and while
    // that read is in flight the SVG carries an empty-state <text> ("Loading…"). Wait for that read
    // to land (the app's state, not a delay) so the audit never measures a card that is still
    // loading — the recorded flake was exactly that placeholder being sampled, at whatever size the
    // transient label happened to render.
    await page.waitForFunction(() => {
      const card = document.querySelector('#phone-machines-card');
      if (!card) return false;
      return Array.from(card.querySelectorAll('text.machine-spark-empty'))
        .every((label) => !String(label.textContent || '').includes('Loading'));
    });
    const more = await audit(page, CHROME);
    expect.soft(more.small, `More targets under 44 px:\n${more.small.join('\n')}`).toEqual([]);
    expect.soft(more.tiny, `More text under 12 px:\n${more.tiny.join('\n')}`).toEqual([]);
  });

  test('the system back gesture closes a session screen and stays on /m/', async ({ page }) => {
    await openHome(page, fixture(3));
    await page.locator('.session-row[data-open-session="need-1"]').click();
    await expect(page.locator('body.detail-open')).toHaveCount(1);
    await page.goBack();
    await expect(page.locator('body.detail-open')).toHaveCount(0);
    await expect(page.locator('#status-content .section-block').first()).toBeVisible();
    expect(new URL(page.url()).pathname.startsWith('/m')).toBe(true);
  });

  test('the on-screen back consumes the pushed entry; entries do not pile up', async ({ page }) => {
    await openHome(page, fixture(3));
    const before = await page.evaluate(() => history.length);
    for (let i = 0; i < 3; i += 1) {
      await page.locator('.session-row[data-open-session="need-1"]').click();
      await expect(page.locator('body.detail-open')).toHaveCount(1);
      await page.locator('#detail-back').click();
      await expect(page.locator('body.detail-open')).toHaveCount(0);
    }
    const after = await page.evaluate(() => history.length);
    expect(after - before).toBeLessThanOrEqual(1);
    expect(new URL(page.url()).pathname.startsWith('/m')).toBe(true);
  });

  test('back gesture closes a bottom sheet first, then the session screen', async ({ page }) => {
    await openHome(page, fixture(3));
    await page.locator('[data-open-worktree-sheet]').click();
    await expect(page.locator('#review-sheet')).toBeVisible();
    await page.goBack();
    await expect(page.locator('#review-sheet')).toBeHidden();
    await expect(page.locator('#status-content .section-block').first()).toBeVisible();
    await page.locator('.session-row[data-open-session="need-1"]').click();
    await expect(page.locator('body.detail-open')).toHaveCount(1);
    await page.goBack();
    await expect(page.locator('body.detail-open')).toHaveCount(0);
    await expect(page.locator('#status-content .section-block').first()).toBeVisible();
    // The code review now opens from the More tab's Review browse (more.js): it lists
    // GET /api/reviews/tracked-projects; each project button calls openReview({ project }).
    // Background renderMore() calls (refresh(), setTab's deferred chain) leave the
    // browse alone while it is the live More subview (state.moreSubview guard).
    await openReviewFromMore(page, { name: 'project-a', path: '/Users/example-test/ws/project/project-a' });
    await expect(page.locator('#review-view.active')).toHaveCount(1);
    await page.goBack();
    await expect(page.locator('#review-view.active')).toHaveCount(0);
    expect(new URL(page.url()).pathname.startsWith('/m')).toBe(true);
  });

  test('skeleton: five aria-hidden rows while the first standup load is pending', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, { standupSessions: fixture(3), standupDelayMs: 500 });
    await page.goto(`${getBaseURL()}/m/`);
    const rows = page.locator('#status-body .skeleton-row');
    await expect(rows).toHaveCount(5);
    await expect(page.locator('#status-content')).toHaveAttribute('aria-busy', 'true');
    expect(await rows.evaluateAll((els) => els.every((el) => el.getAttribute('aria-hidden') === 'true'))).toBe(true);
    await expect(page.getByText('Loading CTM sessions')).toHaveCount(0);
    await expect(page.locator('#status-content .session-row').first()).toBeVisible();
    await expect(page.locator('.skeleton-row')).toHaveCount(0);
    await expect(page.locator('#status-content')).not.toHaveAttribute('aria-busy', 'true');
  });

  test('toast: transient messages go to a status toast, the connection chip keeps connection state', async ({ page }) => {
    await openHome(page, fixture(3));
    await page.locator('[data-home-inactive-toggle]').click();
    // Gate CK116o: the chip was snapshotted mid-sync ("Syncing") and then went "Live" on its own; snapshot only the steady connected state.
    // No inner deadline: falls back to the config's expect.timeout (60 000,
    // tests/rendering/playwright.config.js:28), no shorter than the 15 s it replaces.
    await expect(page.locator('#connection-chip')).toHaveText(/^(Live|Verified)$/);
    const chipBefore = await page.locator('#connection-chip').textContent();
    await page.locator('.session-row[data-open-session="ina-001"] [data-wake-session]').click();
    const toast = page.locator('#app-toast');
    await expect(toast).toBeVisible();
    await expect(toast).toHaveAttribute('role', 'status');
    await expect(toast).toContainText('Wake requested');
    const chipAfter = await page.locator('#connection-chip').textContent();
    expect(chipAfter).toBe(chipBefore);
    expect(chipAfter).not.toContain('Wake requested');
    const geometry = await page.evaluate(() => ({
      toastBottom: document.querySelector('#app-toast').getBoundingClientRect().bottom,
      navTop: document.querySelector('.bottom-nav').getBoundingClientRect().top,
    }));
    expect(geometry.toastBottom).toBeLessThanOrEqual(geometry.navTop);
    // The toast's own TTL hides it; the assertion waits on the DOM state (hidden), so it needs no
    // verdict-bearing deadline — expect.timeout (60 000) bounds it as a hang guard.
    await expect(toast).toBeHidden();
  });

  test('pin session: pinned roots render once first and native activation does not open detail', async ({ page }) => {
    const sessions = [
      card('pinned-root', 'running', { lifecyclePinned: true }),
      card('plain-root', 'running'),
      card('worker', 'running', { agentRole: 'worker', parentAgentSessionId: 'pinned-root' }),
    ];
    // The pin route is admin-scoped on the server (lib/auth-rules.js); step-up was removed, so
    // this fixture carries the admin scope and the ordinary journey posts once with no confirmation.
    const pinRequests = [];
    const api = await openHome(page, sessions, {
      auth: { scopes: ['read', 'respond', 'create', 'admin'], stepUpFresh: true },
      onPin: (route, { id, body }) => {
        pinRequests.push({ id, body });
        const saved = sessions.find((session) => session.id === id);
        saved.lifecyclePinned = body.pinned === true;
        return json(route, { ok: true, sessionId: id, pinned: saved.lifecyclePinned });
      },
    });
    const pinned = page.locator('#status-body [data-home-section="Pinned"]');
    await expect(pinned).toContainText('pinned-root');
    await expect(pinned.locator('[data-open-session="pinned-root"]')).toHaveCount(1);
    await expect(pinned.locator('[data-phone-session-pin]')).toHaveCount(1);
    const workerToggle = pinned.locator('[data-home-worker-toggle]');
    if (await workerToggle.getAttribute('aria-expanded') !== 'true') await workerToggle.click();
    await expect(workerToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(pinned.locator('[data-open-session="worker"]')).toBeVisible();
    await expect(page.locator('[data-open-session="worker"] [data-phone-session-pin]')).toHaveCount(0);
    const pin = pinned.locator('[data-phone-session-pin]');
    await pin.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('body.detail-open')).toHaveCount(0);
    await expect(pinned).toHaveCount(0);
    // A fresh phone authorizes without a confirmation: the unpin above posted exactly once.
    expect(api.stepUpBeginRequests()).toBe(0);
    expect(pinRequests).toHaveLength(1);
    expect(pinRequests[0].body).toEqual({ pinned: false });
    const unpinned = page.locator('[data-open-session="pinned-root"] [data-phone-session-pin]');
    await expect(unpinned).toHaveAttribute('aria-pressed', 'false');
    const unpinnedBackground = await unpinned.evaluate((node) => getComputedStyle(node).backgroundColor);
    await unpinned.focus();
    await page.keyboard.press(' ');
    const restored = page.locator('#status-body [data-home-section="Pinned"] [data-phone-session-pin]');
    await expect(restored).toHaveAttribute('aria-pressed', 'true');
    await expect(restored).toBeFocused();
    expect(await restored.evaluate((node) => getComputedStyle(node).backgroundColor)).not.toBe(unpinnedBackground);
    await expect(page.locator('body.detail-open')).toHaveCount(0);
    await page.locator('[data-tab="agents"]').click();
    await expect(page.locator('#agents-content [data-home-section="Pinned"] [data-open-session="pinned-root"]')).toHaveCount(1);
    const agentsPin = page.locator('#agents-content [data-open-session="pinned-root"] [data-phone-session-pin]');
    await agentsPin.focus();
    await page.keyboard.press(' ');
    await expect(agentsPin).toHaveAttribute('aria-pressed', 'false');
    await expect(agentsPin).toBeFocused();
    // Status stays mounted behind the active Agents view; restoration must not select this duplicate.
    await expect(page.locator('#status-content [data-open-session="pinned-root"] [data-phone-session-pin]')).toHaveCount(1);
    await page.keyboard.press(' ');
    await expect(agentsPin).toHaveAttribute('aria-pressed', 'true');
    await expect(agentsPin).toBeFocused();
    await page.locator('[data-tab="status"]').click();
    await page.locator('#home-search-input').fill('pinned-root');
    await expect(page.locator('#status-body [data-home-section="Pinned"] [data-open-session="pinned-root"]')).toHaveCount(1);
    // Step-up was removed: a pin carries no passkey ceremony, so no confirmation
    // sheet ever opens and no /api/auth/begin|finish-step-up call is made on any tap. This toggle still
    // posts its own intent through the shared private mutation runner; the failure path is covered by
    // the sibling test below.
    expect(api.stepUpBeginRequests()).toBe(0);
    expect(api.stepUpFinishRequests()).toBe(0);
    await expect(page.locator('#stepup-sheet')).toBeHidden();
  });

  test('pin session: failed save leaves displayed pin state unchanged and keeps a 44px target', async ({ page }) => {
    let requests = 0;
    let readOnly = false;
    const auth = () => ({
      authenticated: true,
      isLoopback: false,
      deviceId: 'device_phone',
      tokenLabel: 'Owner iPhone',
      source: 'device-token',
      stepUpFresh: true,
      scopes: readOnly ? ['read', 'respond', 'create'] : ['read', 'respond', 'create', 'admin'],
    });
    await openHome(page, [card('pin-fail', 'running')], {
      auth: auth(),
      authMeHandler: (route) => json(route, { auth: auth() }),
      onPin: (route) => { requests += 1; return json(route, { ok: false, sessionId: 'pin-fail', pinned: true }, 500); },
    });
    const pin = page.locator('[data-open-session="pin-fail"] [data-phone-session-pin]');
    const box = await pin.boundingBox();
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await pin.click();
    await expect(page.locator('#app-toast')).toContainText('Could not pin this session');
    expect(requests).toBe(1);
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('body.detail-open')).toHaveCount(0);
    // Read-only: the server authorizes /pin as admin (lib/auth-rules.js), so the same phone losing that
    // scope must show a disabled control that still states the pinned state, keeps its label and its
    // 44px target, and sends nothing and asks for no verification.
    readOnly = true;
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.refresh());
    await expect(pin).toBeDisabled();
    await expect(pin).toHaveAttribute('aria-label', 'Pin session');
    await expect(pin).toHaveAttribute('aria-pressed', 'false');
    await expect(pin).toHaveAttribute('title', 'Admin access is required to pin sessions');
    // Read-only is not busy: a disabled control that is NOT aria-busy keeps the default cursor (only a
    // pending pin, which carries aria-busy="true", may show progress).
    await expect(pin).not.toHaveAttribute('aria-busy', 'true');
    expect(await pin.evaluate((node) => getComputedStyle(node).cursor)).toBe('default');
    const readOnlyBox = await pin.boundingBox();
    expect(readOnlyBox.width).toBeGreaterThanOrEqual(44);
    expect(readOnlyBox.height).toBeGreaterThanOrEqual(44);
    expect(requests).toBe(1);
    await expect(page.locator('#stepup-sheet')).toBeHidden();
  });
});
