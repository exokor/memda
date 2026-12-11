// @ts-check
// Phone owner-ask relay outcome (client half). Viewport 390x844.
// The API mock below is copied from mobile-home-layout.spec.js (routeMobileApi); only the standup feed varies.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
const { fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
installRenderIsolation(test);

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'wait' });
});

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

function mobileDocumentReviewFixture(overrides = {}) {
  return {
    id: 711,
    review: {
      id: 711,
      review_type: 'doc',
      artifact_path: '/Users/test/ws/project/auth/docs/guide.md',
      project_path: '/Users/test/ws/project/auth',
      comments: [],
    },
    document: {
      path: '/Users/test/ws/project/auth/docs/guide.md',
      relativePath: 'docs/guide.md',
      projectRoot: '/Users/test/ws/project/auth',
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
  const nativeSubagentRequests = [];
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
      project: '/Users/test/ws/project/phone',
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
    const real = await route.fetch({ headers });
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
      cwd: payload.cwd || '/Users/test/ws/project',
      title: payload.title || 'Resumed session',
    }, 201);
  });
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
  await page.route('**/api/push/vapid-public-key', (route) => json(route, {
    ok: true,
    public_key: 'BTestPublicKey',
  }));
  // The three Memda proxy stubs the mobile-home-layout copy carries (`/api/memda/alerts`,
  // `/api/memda/chat/history`, `/api/memda/skills`) are NOT carried over: no relay case in this file opens the
  // Memda page, and a literal spelling the box-side project directory in a NEW test file is a new site for
  // tools/layout-literal-lint.js, whose ledger lint/layout-literal-baseline.json is shrink-only
  // (mobile-wake-banner.spec.js drops the same three for the same reason).
  await page.route('**/api/setup/test-key**', async (route) => {
    setupTestRequests += 1;
    if (options.setupTestHandler) {
      await options.setupTestHandler(route);
      return;
    }
    return json(route, options.setupTestResponse || { ok: true, model: 'deepseek-v4-pro' });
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
    await page.route((url) => url.pathname.includes('/native-subagents/') && url.pathname.endsWith('/messages'), async (route) => {
    const requestUrl = new URL(route.request().url());
    const cursor = requestUrl.searchParams.get('cursor') || '';
    const hasCursor = requestUrl.searchParams.has('cursor');
    expect(hasCursor).toBe(Boolean(cursor));
    nativeSubagentRequests.push({ requestNumber: nativeSubagentRequests.length + 1, url: requestUrl.pathname + requestUrl.search, cursor, hasCursor });
    if (options.nativeSubagentHandler) return options.nativeSubagentHandler(route, nativeSubagentRequests.at(-1));
    const key = decodeURIComponent(requestUrl.pathname.split('/native-subagents/')[1].split('/messages')[0]);
    const provider = key.startsWith('codex:') ? 'codex' : 'claude';
    const childId = key.split(':').pop();
    // The phone dialog renders the same conversation-turn markup as desktop — a human
    // prompt opens the turn and the assistant row (carrying the hostile payload) fills its body.
    return json(route, {
      version: 1, readOnly: true,
      child: { key, id: childId, leadId: 'ns-lead', provider, kind: 'Explore', label: provider === 'codex' ? 'Codex child' : 'Explore repo', model: provider === 'codex' ? 'gpt-5-codex' : 'claude-sonnet-5-5', status: 'running' },
      state: 'ready', messages: [
        { id: `mobile-child-${childId}-p`, role: 'user', text: `Phone ${provider} child request`, timestamp: '2026-10-13T01:59:59.000Z', metadata: { v: 1 }, provenance: 'human' },
        { id: `mobile-child-${childId}`, role: 'assistant', text: `Phone ${provider} child transcript marker. <img src=x onerror=alert(1)><form action="/api/sessions/workers/retire" method="post" onsubmit="alert(1)"><input autofocus name="ids" value="worker-a"><button type="submit" formaction="/api/sessions/workers/retire" formmethod="post">Submit child form</button></form><div contenteditable="TRUE" autofocus>Editable child content</div>`, timestamp: '2026-10-13T02:00:00.000Z', metadata: { v: 1 } },
      ],
      nextCursor: null, range: { startByte: 0, endByte: 49, snapshotBytes: 49 },
      coverage: { skippedRecords: 0, malformedRecords: 0, partialTail: false, atSnapshotEnd: true },
    });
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
        cwd: '/Users/test/ws/project/auth',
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
    nativeSubagentRequests: () => nativeSubagentRequests.slice(),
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

/* ==================================================================================================
 * The phone's CLIENT half of a coordinator relay refusal.
 *
 * The SERVER half — a member whose OWNER GATE refuses hub A's forward answers 403 `owner_required`, and
 * hub A stamps the phone's answer 502 `owner_refused_relay` (lib/owner-asks-relay-stamp.js) — is proven
 * in tests-integration/owner-asks-three-instance.test.js. Here the decide route answers that
 * EXACT 502 body and the phone page must do what a refused relay requires: the sentence lands ON THE CARD, the page
 * is NOT treated as unauthenticated (no blocked card, no `/api/auth/identity` re-verify, the connection
 * chip untouched), and the home list is still the session list. A 200, for contrast, resolves the card.
 *
 * The card, the pill and the sentence are the CORE modules' (public/js/core/owner-asks-inbox.js renders
 * the `data-owner-ask-*` markup; owner-asks-outcome.js owns the wording). public/m/owner-asks.js only
 * splices the sentence into the card it names (`_injectNotices`, `data-owner-ask-notice-for`), so this
 * file asserts the module's own output and restates nothing.
 * ============================================================================================== */

const RELAY_BOX = 'ctm-box-relay-0f2e';
const RELAY_BOX_NAME = 'box-beta';
const RELAY_HUB = 'ctm-hub-a';
const RELAY_ASK_ID = 'access:0f2e6d1a-0000-4000-8000-000000005a01';
const RELAY_CALLER_SESSION = 'relay-box-session-0f2e';
// The member's own owner-gate refusal, carried verbatim inside the coordinator's 502
// (lib/owner-asks-relay-stamp.js: `upstream: {status, error, auth_error}`).
const RELAY_UPSTREAM = { status: 403, error: 'owner_required', auth_error: '' };
const RELAY_REFUSAL_BODY = {
  error: 'owner_refused_relay', machine: RELAY_BOX, answeredBy: RELAY_BOX, relayedBy: RELAY_HUB, upstream: RELAY_UPSTREAM,
};
// THE sentence, byte for byte as public/js/core/owner-asks-outcome.js builds it:
//   `<machine> refused <hub>'s relay of your answer (<why>). Your phone is still paired. Answer it on <machine>.`
//   `<machine> refused the relay of your answer (<why>). Your phone is still paired. Answer it on <machine>.`
// `machine` is the ask's own `machineName` (the 502 body names ids only) and `why` is the upstream
// `auth_error` then its `error`. The hub is NAMED only when one is known; an owner-ask frame carries no
// `hubName` (lib/owner-asks.js `accessAsks`) and this case passes no `options.hubName`, so the module says
// "the relay of your answer" — never a mid-sentence "This computer" that names nothing.
const RELAY_REFUSAL_SENTENCE = `${RELAY_BOX_NAME} refused the relay of your answer (owner_required). `
  + `Your phone is still paired. Answer it on ${RELAY_BOX_NAME}.`;

/** ONE access ask, the shape lib/owner-asks.js `accessAsks` produces. */
function relayAccessAsk() {
  return {
    id: RELAY_ASK_ID, kind: 'access', machine: RELAY_BOX, machineName: RELAY_BOX_NAME,
    sessionId: '', sessionLabel: RELAY_CALLER_SESSION,
    title: `${RELAY_CALLER_SESSION} wants to run commands and read files on ${RELAY_BOX_NAME}`,
    detail: 'pwd', createdAt: NOW - 60_000, expiresAt: null,
    actions: ['allow', 'deny', 'open'],
    ref: {
      pendingId: '0f2e6d1a-0000-4000-8000-000000005a01', tier: 'exec', callerMachine: 'ctm-hub-b',
      callerSessionId: RELAY_CALLER_SESSION, openSessionId: RELAY_CALLER_SESSION, source: 'relay', lane: 'peer-control',
    },
  };
}

/** The passkey ceremony is external browser I/O, so the fixture supplies ONLY `navigator.credentials.get` (and
 *  `PublicKeyCredential`); `runAuthorizedAction` -> `confirmStepUp`, the `#stepup-confirm`
 *  click and the begin/finish-step-up API are the app's own code. Same shape as mobile-pwa.spec.js's helper. */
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
      },
    });
  });
}

/**
 * Open /m/ at 390x844 with ONE owner-ask waiting, and instrument the three things this half is about:
 * every `/api/auth/identity` read the page makes, every decide POST it sends, and the passkey gate
 * (`/api/auth/begin-step-up` per tap).
 */
async function openPhoneWithOwnerAsk(page, { ask, onDecide }) {
  await page.setViewportSize({ width: 390, height: 844 });
  await installFakeMobilePasskey(page);
  const identityRequests = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/auth/identity') identityRequests.push(request.url());
  });
  const decidePosts = [];
  const routes = await routeMobileApi(page, { standupSessions: [card('run-1', 'running'), card('need-1', 'needs_you')] });
  // Registered AFTER routeMobileApi — the most recently added handler is tried FIRST, and both globs are
  // path-anchored (`**/api/owner-asks` cannot match `/api/owner-asks/decide`), so neither falls through
  // to the real dev server.
  await page.route('**/api/owner-asks/decide', async (route) => {
    decidePosts.push(JSON.parse(route.request().postData() || '{}'));
    return onDecide(route);
  });
  await page.route('**/api/owner-asks', (route) => json(route, {
    asks: [ask],
    machines: [{ machine: ask.machine, machineName: ask.machineName, stale: false, derived: false }],
  }));
  await page.goto(`${getBaseURL()}/m/`);
  await expect(page.locator('#status-content .section-block').first()).toBeVisible();
  return { identityRequests, decidePosts, stepUpBeginRequests: routes.stepUpBeginRequests, stepUpFinishRequests: routes.stepUpFinishRequests };
}

/** An access tap completes its one passkey ceremony before it POSTs; the sheet is the app's own. */
async function completeStepUp(page) {
  await expect(page.locator('#stepup-sheet')).toBeVisible();
  await page.locator('#stepup-confirm').click();
  await expect(page.locator('#stepup-sheet')).toBeHidden();
}

/** The card the ask renders as, revealed the way the owner reveals it: one tap on the pill. */
async function openOwnerAskCard(page) {
  await expect(page.locator('[data-owner-ask-pill]')).toBeVisible();
  await page.locator('[data-owner-ask-pill]').click();
  const askCard = page.locator(`.owner-ask-item[data-owner-ask-item="${RELAY_BOX}/${RELAY_ASK_ID}"]`);
  await expect(askCard).toBeVisible();
  return askCard;
}

/** The access card's own first Allow choice — `Allow 1 h`, `ttlSec` 3600. */
function relayAllowChoice(askCard) {
  return askCard.locator('[data-owner-ask-decision="allow"][data-owner-ask-ttl="3600"]');
}

/** A fresh mktemp-style dir per case, so two runs never overwrite each other's evidence. */
function relayShotDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-relay-owner-ask-'));
}

test.describe('Phone owner-ask relay outcome (client half)', () => {
  test('a refused relay shows its refusal sentence on the card and the phone is not blocked', async ({ page }, testInfo) => {
    const { identityRequests, decidePosts, stepUpBeginRequests, stepUpFinishRequests } = await openPhoneWithOwnerAsk(page, {
      ask: relayAccessAsk(),
      onDecide: (route) => json(route, RELAY_REFUSAL_BODY, 502),
    });
    const askCard = await openOwnerAskCard(page);
    // The page state a refused ACTION must leave exactly as it was.
    const chipBefore = await page.locator('#connection-chip').evaluate((el) => ({ className: el.className, text: el.textContent }));
    const rowsBefore = await page.locator('#status-body .session-row').count();
    const identityBefore = identityRequests.length;
    const shots = relayShotDir();
    await page.screenshot({ path: path.join(shots, 'refused-before.png'), fullPage: true });

    await relayAllowChoice(askCard).click();
    await completeStepUp(page);
    // The tap ran exactly ONE passkey ceremony, and its decision left the phone once.
    await expect.poll(() => stepUpBeginRequests()).toBe(1);
    expect(stepUpFinishRequests()).toBe(1);

    // The sentence is ON THE CARD that asked for the action, not a page banner.
    const notice = askCard.locator(`.owner-ask-notice[data-owner-ask-notice-for="${RELAY_BOX}/${RELAY_ASK_ID}"]`);
    await expect(notice).toHaveText(RELAY_REFUSAL_SENTENCE);
    const refusedShot = path.join(shots, 'refused-after.png');
    await page.screenshot({ path: refusedShot, fullPage: true });
    await testInfo.attach('owner-ask-relay-refused-after.png', { path: refusedShot, contentType: 'image/png' });
    // eslint-disable-next-line no-console
    console.log(`[owner-ask relay refused] screenshots in ${shots}`);

    // The screenshot above is the whole state: the sentence on the card AND the home tile in its
    // "N Asks" form, both inside the captured 390x844 viewport.
    const countsRow = page.locator('.home-counts');
    await expect(countsRow).toBeVisible();
    await expect(countsRow).toContainText('Asks');
    expect(await countsRow.evaluate((el) => el.getBoundingClientRect().bottom), 'the tile sits inside the 844px viewport')
      .toBeLessThanOrEqual(844);
    // The phone sent the phone-shaped answer it meant to: the button's own choice rides with it.
    expect(decidePosts).toEqual([{ machine: RELAY_BOX, id: RELAY_ASK_ID, decision: 'allow', ttlSec: 3600 }]);
    // An ACTION's refusal is judged by its own card — the page never re-verifies identity.
    expect(identityRequests.length, 'no /api/auth/identity re-verify for a refused action').toBe(identityBefore);
    // The connection chip is untouched...
    expect(await page.locator('#connection-chip').evaluate((el) => ({ className: el.className, text: el.textContent }))).toEqual(chipBefore);
    // ...and the home list is still the session list: no blocked card took #status-body over.
    expect(await page.locator('#status-body .session-row').count()).toBe(rowsBefore);
    await expect(page.locator('#status-body .phone-blocked-card')).toHaveCount(0);
    await expect(page.locator('#status-body .session-row[data-open-session="run-1"]')).toBeVisible();
    // The card STAYS (the answer was refused, not delivered) so the owner can answer it on the machine.
    await expect(askCard).toBeVisible();
    await expect(notice).toBeVisible();
  });

  test('a decide the coordinator answers 200 resolves the card and moves it off the list', async ({ page }, testInfo) => {
    const { decidePosts, stepUpBeginRequests, stepUpFinishRequests } = await openPhoneWithOwnerAsk(page, {
      ask: relayAccessAsk(),
      onDecide: (route) => json(route, { ok: true, state: 'resolved', decision: 'allow', granted: { tier: 'exec', ttlSec: 3600 } }),
    });
    const askCard = await openOwnerAskCard(page);
    await relayAllowChoice(askCard).click();
    await completeStepUp(page);
    // One tap, one passkey ceremony, and the decision leaves the phone once.
    await expect.poll(() => stepUpBeginRequests()).toBe(1);
    expect(stepUpFinishRequests()).toBe(1);

    // The card is GONE, and the host it left behind says what the answer did.
    await expect(askCard).toHaveCount(0);
    await expect(page.locator('#owner-asks-host .owner-ask-notice'))
      .toHaveText(`Allowed exec for ${RELAY_CALLER_SESSION} for 1 h`);
    expect(decidePosts).toEqual([{ machine: RELAY_BOX, id: RELAY_ASK_ID, decision: 'allow', ttlSec: 3600 }]);
    await expect(page.locator('#status-body .session-row[data-open-session="run-1"]')).toBeVisible();
    const resolvedShot = path.join(relayShotDir(), 'resolved.png');
    await page.screenshot({ path: resolvedShot, fullPage: true });
    await testInfo.attach('owner-ask-relay-resolved.png', { path: resolvedShot, contentType: 'image/png' });
    // eslint-disable-next-line no-console
    console.log(`[owner-ask relay resolved] screenshot at ${resolvedShot}`);
  });
});
