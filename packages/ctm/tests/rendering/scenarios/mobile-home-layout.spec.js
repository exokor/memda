// @ts-check
// Phone home layout: running first, one-line rows, Inactive collapsed. Viewport 390x664.
// The API mock below is copied from mobile-pwa.spec.js (routeMobileApi); only the standup feed varies.

const { test, expect } = require('@playwright/test');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
const { fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
const { assertQuietClearFinishedUx, readCompactHomeRows } = require('../helpers/clear-finished-ux');
installRenderIsolation(test);

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'wait' });
});

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

// The phone dialog is the same conversation log — section.prompt-turn cards, newest open.
async function expectVisibleNativeChildMessage(page, marker, testInfo) {
  const content = page.locator('#native-subagent-review .native-review-content');
  try {
    await expect(content.locator('section.prompt-turn').last()).toBeVisible();
    await expect(content.locator('section.prompt-turn').last().locator('.prompt-turn-response')).toContainText(marker);
  } catch (error) {
    const diagnostic = await page.locator('#native-subagent-review').evaluate((host) => {
      const inspect = (node) => {
        const style = getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return { tag: node.tagName, className: node.className, text: node.textContent?.slice(0, 240) || '',
          display: style.display, visibility: style.visibility, opacity: style.opacity, overflow: style.overflow,
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } };
      };
      return { dialog: { open: host.open, hidden: host.hidden, rect: inspect(host) },
        content: inspect(host.querySelector('.native-review-content')),
        turns: Array.from(host.querySelectorAll('.native-review-content section.prompt-turn'))
          .map((turn) => ({ ...inspect(turn), header: turn.querySelector('.prompt-turn-header') && inspect(turn.querySelector('.prompt-turn-header')),
            body: turn.querySelector('.prompt-turn-response') && inspect(turn.querySelector('.prompt-turn-response')) })),
        viewport: { width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth } };
    });
    await testInfo.attach('native-child-visible-render-diagnostic', { body: Buffer.from(JSON.stringify(diagnostic, null, 2)), contentType: 'application/json' });
    throw error;
  }
}

async function assertSafeTranscriptMarkup(page) {
  const stats = await page.locator('#native-subagent-review .native-review-content').evaluate((content) => ({
    controls: content.querySelectorAll('form, input, select, option, optgroup, textarea, fieldset, legend, label, output, datalist, button[type="submit"]').length,
    formAttributes: content.querySelectorAll('[action], [method], [form], [formaction], [formenctype], [formmethod], [formnovalidate], [formtarget]').length,
    editable: content.querySelectorAll('[contenteditable]').length,
    autofocus: content.querySelectorAll('[autofocus]').length,
    // Turn markup is rendered from provider text, so the on*/href passes must still bite there.
    eventHandlers: Array.from(content.querySelectorAll('*'))
      .flatMap((node) => Array.from(node.attributes).map((attr) => attr.name.toLowerCase()))
      .filter((name) => name.startsWith('on')).length,
    hrefs: content.querySelectorAll('a[href]').length,
  }));
  expect(stats).toEqual({ controls: 0, formAttributes: 0, editable: 0, autofocus: 0, eventHandlers: 0, hrefs: 0 });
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
  await page.setViewportSize({ width: 390, height: 664 });
  const api = await routeMobileApi(page, { standupSessions, ...options });
  await page.goto(`${getBaseURL()}/m/`);
  await expect(page.locator('#status-content .section-block').first()).toBeVisible();
  return api;
}

test.describe('Phone home layout', () => {
  test('running first, counts row first, one-line rows, Inactive collapsed', async ({ page }, testInfo) => {
    // One deferred card active 2 h ago belongs in Recent, with its deferred pill and Wake.
    await openHome(page, [...fixture(), card('def-recent', 'inactive', { lastActivity: ago(2 * 3_600_000) })]);
    const content = page.locator('#status-content');

    // Healthy access: nothing above the counts row, and the filter box sits below it
    const tops = await page.evaluate(() => ({
      topbar: document.querySelector('.app-topbar').getBoundingClientRect().bottom,
      counts: document.querySelector('.home-counts').getBoundingClientRect().top,
      search: document.querySelector('#home-search').getBoundingClientRect().top,
      strip: document.querySelectorAll('.home-access-strip, .mobile-auth-recovery-card').length,
      firstHead: document.querySelector('#status-head').firstElementChild.className,
    }));
    expect(tops.strip).toBe(0);
    expect(tops.firstHead).toContain('home-counts');
    expect(tops.counts).toBeLessThan(tops.search);
    expect(tops.counts - tops.topbar).toBeLessThanOrEqual(16);

    // counts row text
    const counts = (await page.locator('.home-count').allTextContents()).map((t) => t.replace(/\s+/g, ' ').trim());
    // The tile keeps its own short form (the "N session(s) need(s) you" wording truncated at 390px).
    expect(counts).toEqual(['2 Running', '1 Asks', '5 Recent']);

    // First row near the top, at least five rows fully inside the viewport
    const topbarBottom = await page.locator('.app-topbar').evaluate((el) => el.getBoundingClientRect().bottom);
    const geometry = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('#status-content .session-row'));
      const nav = document.querySelector('.bottom-nav').getBoundingClientRect().top;
      return {
        firstTop: rows[0].getBoundingClientRect().top,
        rowBoxes: rows.map(row => row.getBoundingClientRect().toJSON()),
        headingBoxes: Array.from(document.querySelectorAll('#status-content .section-block')).map(block => ({ box: block.querySelector('.section-title')?.getBoundingClientRect().toJSON(), paddingTop: getComputedStyle(block).paddingTop })),
        rowStyles: rows.map(row => ({ font: getComputedStyle(row).fontSize, line: getComputedStyle(row).lineHeight, minHeight: getComputedStyle(row).minHeight, pin: row.querySelector('.phone-session-pin')?.getBoundingClientRect().toJSON() })),
        viewport: { width: innerWidth, height: innerHeight, scrollX: window.scrollX, scrollY: window.scrollY, appScroll: document.querySelector('#app-main')?.scrollTop, navBox: document.querySelector('.bottom-nav').getBoundingClientRect().toJSON() },
        fully: rows.filter((r) => { const b = r.getBoundingClientRect(); return b.top >= 0 && b.bottom <= Math.min(window.innerHeight, nav); }).length,
      };
    });
    const servedCss = await page.request.get(`${getBaseURL()}/m/app.css`);
    await testInfo.attach('status-fold-geometry.json', { body: JSON.stringify({ geometry, compactRows: await readCompactHomeRows(page, '#status-content .session-row'), css: { status: servedCss.status(), sha256: require('node:crypto').createHash('sha256').update(await servedCss.body()).digest('hex') } }), contentType: 'application/json' });
    expect(geometry.firstTop - topbarBottom).toBeLessThanOrEqual(200);
    expect(geometry.fully).toBeGreaterThanOrEqual(5);

    // Section order and collapsed Inactive
    const order = await content.evaluate((el) => Array.from(el.querySelectorAll('[data-home-section]')).map((n) => n.dataset.homeSection));
    expect(order).toEqual(['running', 'needs_you', 'recent', 'inactive']);
    expect(await content.locator('.session-row').count()).toBeLessThanOrEqual(9);
    const head = page.locator('[data-home-inactive-toggle]');
    await expect(head).toContainText('Inactive · 62');
    // Query the live node inside the page: the boot pageshow refresh re-renders #status-body ~150 ms after load,
    // so a handle resolved before that re-render is detached (rect 0) by the time evaluate() runs.
    await expect.poll(() => page.evaluate(() => document.querySelector('[data-home-inactive-toggle]').getBoundingClientRect().height)).toBeGreaterThanOrEqual(48);
    await head.click();
    await expect(content.locator('.session-row')).toHaveCount(70);

    // There is no 72 px cap, so a row's height is its own content (never clipped, never shorter than its columns) and the old compactness bound now applies only to a genuine two-line row — one name band + one meta line, the state chip on the name line; a row that reflows is allowed its extra line. Still <= 1 action plus its pin, never lifecycle and verdict pills.
    const rows = await readCompactHomeRows(page, '#status-content .session-row');
    for (const row of rows) {
      expect(Math.abs(row.h - row.content), `row ${row.id}: height ${row.h} vs its own content ${row.content}`).toBeLessThanOrEqual(1); expect(row.clipped, 'no home row may clip its content').toBe(false);
      if (row.compact) expect(row.h, 'a genuine two-line root row stays compact').toBeLessThanOrEqual(72);
      expect(row.buttons).toBeLessThanOrEqual(1); expect(row.pills.length).toBeLessThanOrEqual(1);
      expect(row.text).not.toContain('A goal that must not render');
      expect(row.text).not.toMatch(/\b(Open|Watch|Review|Dismiss|Restore)\b/);
    }
    expect(await content.locator('.phone-session-pin').count()).toBe(70);
    expect(rows.filter((r) => r.lifecycle > 0 && r.pills.some((c) => c.includes('verdict'))).length).toBe(0);
    // Wake lives only on the deferred rows
    expect(await content.locator('[data-wake-session]').count()).toBe(63);
    const deferredRecent = content.locator('[data-home-section="recent"] .session-row[data-open-session="def-recent"]');
    await expect(deferredRecent).toHaveCount(1);
    await expect(deferredRecent.locator('.session-title-line .state-chip')).toHaveCount(1);
    await expect(deferredRecent.locator('.session-title-line .state-chip')).toHaveText('deferred');
    await expect(deferredRecent.locator('[data-wake-session]')).toHaveCount(1);
    expect(await content.locator('[data-home-section="running"] [data-wake-session]').count()).toBe(0);

    // the diff mark is on a row; the phone has no attention flag mark (desktop parity)
    await expect(page.locator('.session-row[data-open-session="rec-1"] .row-flag')).toHaveCount(0);
    await expect(page.locator('.session-row[data-open-session="need-1"] .row-diff-mark')).toHaveText('2 files · 1 commit');
  });

  test('empty Running is one muted line and rows start near the top', async ({ page }) => {
    await openHome(page, [card('n-1', 'needs_you'), card('n-2', 'needs_you'), card('n-3', 'needs_you')]);
    const m = await page.evaluate(() => {
      const body = document.querySelector('#home-section-running .section-rows');
      const empty = body.querySelector('.empty-state');
      return {
        bodyHeight: body.getBoundingClientRect().height,
        font: parseFloat(getComputedStyle(empty).fontSize),
        text: empty.textContent.trim(),
        textLeft: (() => { const r = document.createRange(); r.selectNodeContents(empty); return r.getBoundingClientRect().left; })(),
        firstRowTop: document.querySelector('#status-content .session-row').getBoundingClientRect().top,
        topbar: document.querySelector('.app-topbar').getBoundingClientRect().bottom,
      };
    });
    expect(m.text).toBe('Nothing running');
    expect(m.font).toBe(14);
    expect(m.bodyHeight).toBeLessThanOrEqual(48);
    expect(m.textLeft).toBeGreaterThanOrEqual(16);
    expect(m.firstRowTop - m.topbar).toBeLessThanOrEqual(260);
  });

  test('no fixed element other than top bar, app-main and bottom nav on Status', async ({ page }) => {
    await openHome(page, fixture());
    const fixed = await page.evaluate(() => Array.from(document.querySelectorAll('body *'))
      .filter((el) => getComputedStyle(el).position === 'fixed')
      .filter((el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; })
      .map((el) => el.id || el.className));
    for (const name of fixed) expect(String(name)).toMatch(/app-topbar|app-main|bottom-nav/);
  });

  test('Inactive stays closed on load; a home filter opens it and shows matches', async ({ page }) => {
    await openHome(page, fixture());
    await expect(page.locator('[data-home-inactive-toggle]')).toHaveAttribute('aria-expanded', 'false');
    await page.locator('#home-search-input').fill('ina-007');
    await expect(page.locator('#status-content .session-row[data-open-session="ina-007"]')).toBeVisible();
    await expect(page.locator('[data-home-inactive-toggle]')).toHaveAttribute('aria-expanded', 'true');
  });

  test('Wake on an inactive row does not open the session', async ({ page }) => {
    await openHome(page, fixture(3));
    await page.locator('[data-home-inactive-toggle]').click();
    await page.locator('.session-row[data-open-session="ina-001"] [data-wake-session]').click();
    await expect(page.locator('body.detail-open')).toHaveCount(0);
  });

  test('Branches with changes opens the worktree list in a bottom sheet', async ({ page }) => {
    await openHome(page, fixture(3));
    const row = page.locator('[data-open-worktree-sheet]');
    await expect(row).toContainText('Branches with changes · 1');
    await row.click();
    await expect(page.locator('#review-sheet')).toBeVisible();
    await expect(page.locator('#review-sheet-list .worktree-summary-row[data-worktree-branch="feature/x"]')).toBeVisible();
  });

  test('access warning line shows only when access is degraded and opens More', async ({ page }) => {
    await openHome(page, fixture(3), {
      phoneHealth: {
        ok: true, level: 'warning', state: 'degraded', can_act_now: false, title: 'Phone access needs attention',
        message: 'Direct browser access is not reachable.',
        sections: [{ id: 'direct_browser', title: 'Direct URL', level: 'warning', status: 'warning', message: 'Not reachable', blocking: true }],
        blocking_sections: [{ id: 'direct_browser', title: 'Direct URL', level: 'warning', status: 'warning', message: 'Not reachable', blocking: true }],
      },
    });
    const strip = page.locator('.home-access-strip');
    await expect(strip).toBeVisible();
    expect(await strip.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(48);
    const order = await page.evaluate(() => ({
      strip: document.querySelector('.home-access-strip').getBoundingClientRect().top,
      counts: document.querySelector('.home-counts').getBoundingClientRect().top,
      search: document.querySelector('#home-search').getBoundingClientRect().top,
    }));
    expect(order.strip).toBeLessThan(order.counts);
    expect(order.counts).toBeLessThan(order.search);
    await strip.click();
    await expect(page.locator('body[data-mobile-tab="more"]')).toHaveCount(1);
  });

  test('500 sessions render <= 25 rows initially and open Inactive within 500 ms', async ({ page }) => {
    await openHome(page, [...fixture(480), ...Array.from({ length: 13 }, (_, i) => card(`rec-x${i}`, 'recent'))]);
    expect(await page.locator('#status-content .session-row').count()).toBeLessThanOrEqual(25);
    const ms = await page.evaluate(async () => {
      const head = document.querySelector('[data-home-inactive-toggle]');
      const t0 = performance.now();
      head.click();
      while (document.querySelectorAll('#status-content .session-row').length < 500) {
        await new Promise((r) => requestAnimationFrame(r));
        if (performance.now() - t0 > 5000) break;
      }
      return performance.now() - t0;
    });
    expect(await page.locator('#status-content .session-row').count()).toBe(500);
    expect(ms).toBeLessThan(500);
  });

  test('the session screen carries Dismiss and no Branch changes button', async ({ page }) => {
    await openHome(page, [...fixture(3), card('rev-1', 'recent', { actionKind: 'review' })]);
    await page.locator('.session-row[data-open-session="need-1"]').click();
    await page.locator('#detail-meta-toggle').click();
    await expect(page.locator('#detail-session-actions [data-detail-dismiss]')).toBeVisible();
    await expect(page.locator('#detail-view [data-review-session]')).toHaveCount(0);
    await expect(page.locator('#detail-session-actions .detail-review-summary, #detail-session-actions .detail-flag-line')).toHaveCount(0);
    const heights = await page.locator('#detail-session-actions button').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
    for (const h of heights) expect(h).toBeGreaterThanOrEqual(44);
    await page.locator('#detail-back').click();
    // A card the standup marks actionKind 'review' carries no review button either,
    // and a fold holding only the model chip still opens (detail-fold.js needs no change).
    await page.locator('.session-row[data-open-session="rev-1"]').click();
    await expect(page.locator('#detail-view [data-review-session]')).toHaveCount(0);
    await expect(page.locator('#detail-session-actions [data-detail-dismiss]')).toHaveCount(0);
    const toggle = page.locator('#detail-meta-toggle');
    await expect(toggle).toBeEnabled();
    if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
    await expect(page.locator('#detail-fold')).toBeVisible();
    await expect(page.locator('#detail-fold .model-switch-chip')).toBeVisible();
    await expect(page.locator('#detail-fold [data-review-session]')).toHaveCount(0);
  });

  // The session header folds the model chip and the session actions behind the meta line
  // (detail-fold.js): collapsed by default, remembered per viewer, empty folds disable the toggle.
  test('the session header folds the model chip and session actions behind the meta line', async ({ page }) => {
    const sessions = [
      card('fold-need', 'needs_you', { model: 'claude-sonnet-4-6', worktreeStatus: { branch: 'feature/x', dirtyFiles: 2, unmergedCommits: 1 } }),
      card('fold-empty', 'recent', { lifecycleState: 'exited' }),
    ];
    await page.setViewportSize({ width: 390, height: 844 });
    await routeMobileApi(page, { standupSessions: sessions });
    await page.route('**/api/sessions/*/lead-model/request', (route) => json(route, { request: null }));
    await page.route('**/api/models/delegate-prefs**', (route) => json(route, {
      effective: { lane: 'native', model: 'sonnet', route_id: '', identity_id: '', display: '', source: 'vendor' },
      ladder: [],
    }));
    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('#status-content .section-block').first()).toBeVisible();

    // a. default: collapsed. The one row between the header and the transcript is the transcript
    // layout control; its geometry is asserted in turn-activity-strip.spec.js ("Phone transcript
    // layout control"), where the transcript-layout cases live so this frozen spec carries none.
    await page.locator('.session-row[data-open-session="fold-need"]').click();
    const toggle = page.locator('#detail-meta-toggle');
    await expect(page.locator('#detail-fold')).toBeHidden();
    await expect(toggle).toBeEnabled();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toHaveAttribute('aria-controls', 'detail-fold');
    await expect(toggle.locator('.detail-meta-chevron')).toBeVisible();

    // b. tap: one compact panel, no Session heading, chip + Dismiss together in one 44 px row.
    await toggle.click();
    await expect(page.locator('#detail-fold')).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#detail-fold .model-switch-chip')).toBeVisible();
    await expect(page.locator('#detail-fold [data-detail-dismiss]')).toBeVisible();
    await expect(page.locator('#detail-view .detail-home-heading')).toHaveCount(0);
    await expect(page.locator('#detail-fold h2')).toHaveCount(0);
    const foldBox = await page.locator('#detail-fold').boundingBox();
    expect(foldBox?.height).toBeLessThanOrEqual(44 + 16 + 1);

    // c. the choice survives a reload, and closing it does too.
    await page.reload();
    await expect(page.locator('#status-content .section-block').first()).toBeVisible();
    await page.locator('.session-row[data-open-session="fold-need"]').click();
    await expect(page.locator('#detail-fold')).toBeVisible();
    await expect(page.locator('#detail-fold .model-switch-chip')).toBeVisible();
    await toggle.click();
    await expect(page.locator('#detail-fold')).toBeHidden();
    await page.reload();
    await expect(page.locator('#status-content .section-block').first()).toBeVisible();
    await page.locator('.session-row[data-open-session="fold-need"]').click();
    await expect(page.locator('#detail-fold')).toBeHidden();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');

    // d. an empty fold disables the toggle and reads as plain text, even with the stored preference open.
    await page.addInitScript(() => localStorage.setItem('ctm.m.detailFoldOpen', '1'));
    await page.reload();
    await expect(page.locator('#status-content .section-block').first()).toBeVisible();
    await page.locator('[data-home-inactive-toggle]').click();
    await page.locator('.session-row[data-open-session="fold-empty"]').click();
    await expect(page.locator('#detail-fold')).toBeHidden();
    await expect(toggle).toBeDisabled();
    await expect(toggle).not.toHaveAttribute('aria-expanded');
    await expect(toggle).not.toHaveAttribute('aria-controls');
    await expect(toggle.locator('.detail-meta-chevron')).toBeHidden();

    // e. the toggle's hit area is >= 40 px tall; the title is still its own element.
    const hit = await toggle.evaluate((el) => el.getBoundingClientRect().height);
    expect(hit).toBeGreaterThanOrEqual(40);
    await expect(page.locator('#detail-title')).toHaveText('recent fold-empty');
  });

  // One worker tree, two screens.
  test('workers nest under their lead with the desktop label; a lead-less worker joins one group', async ({ page }) => {
    await openHome(page, [
      card('tree-lead', 'running'),
      card('tree-w1', 'running', { agentRole: 'worker', parentAgentSessionId: 'tree-lead', title: 'worker one' }),
      card('tree-w2', 'running', { agentRole: 'worker', parentAgentSessionId: 'tree-lead', title: 'worker two' }),
      card('tree-orphan', 'running', { agentRole: 'worker', parentAgentSessionId: '', title: 'worker orphan' }),
    ]);
    const content = page.locator('#status-content');
    const leadToggle = content.locator('[data-home-worker-toggle="tree-lead"]');
    await expect(leadToggle).toContainText('2 workers · 2 working');
    await expect(leadToggle).toHaveAttribute('aria-expanded', 'true');
    // Workers are never ordinary top-level rows: the running section holds only the lead's row.
    await expect(content.locator('[data-home-section="running"] > .section-rows > .session-row')).toHaveCount(1);
    await expect(content.locator('.home-worker-rows .session-row[data-open-session="tree-w1"]')).toBeVisible();
    const leadless = content.locator('[data-home-worker-toggle="__leadless__"]');
    await expect(leadless).toContainText('Workers without a lead');
    await expect(content.locator('.home-workers-leadless .session-row[data-open-session="tree-orphan"]')).toBeVisible();
    await leadToggle.click();
    await expect(content.locator('[data-home-worker-toggle="tree-lead"]')).toHaveAttribute('aria-expanded', 'false');
    await expect(content.locator('.session-row[data-open-session="tree-w1"]')).toHaveCount(0);
  });

  test('the Agents tab nests workers the same way', async ({ page }) => {
    await openHome(page, [
      card('tree-lead', 'running'),
      card('tree-w1', 'running', { agentRole: 'worker', parentAgentSessionId: 'tree-lead', title: 'worker one' }),
      card('tree-orphan', 'running', { agentRole: 'worker', parentAgentSessionId: '', title: 'worker orphan' }),
    ]);
    await page.locator('[data-tab="agents"]').click();
    const agents = page.locator('#agents-content');
    await expect(agents.locator('[data-home-worker-toggle="tree-lead"]')).toContainText('1 worker · 1 working');
    await expect(agents.locator('.home-worker-rows .session-row[data-open-session="tree-w1"]')).toBeVisible();
    await expect(agents.locator('[data-home-worker-toggle="__leadless__"]')).toContainText('Workers without a lead');
    await expect(agents.locator('.home-workers-leadless .session-row[data-open-session="tree-orphan"]')).toBeVisible();
    await expect(agents.locator(':scope > .session-row')).toHaveCount(1);
    await agents.locator('[data-home-worker-toggle="tree-lead"]').click();
    await expect(agents.locator('[data-home-worker-toggle="tree-lead"]')).toHaveAttribute('aria-expanded', 'false');
  });
  // The phone mirrors the desktop clear controls.
  function retireWorkerCards() {
    return [
      card('retire-lead', 'running', { title: 'retire lead — phone home row recovery', meta: { machine: 'fixture-node-02', machineName: 'Fixture remote builder 02' } }),
      card('retire-done1', 'recent', { agentRole: 'worker', parentAgentSessionId: 'retire-lead', workerTerminal: true, lifecycleState: 'exited', title: 'Rewrite the phone home row hierarchy for long names', model: 'example-model-v9-preview-2030-12-31-experimental-build', meta: { machine: 'fixture-remote-builder-02', machineName: 'Fixture remote builder 02' } }),
      card('retire-done2', 'recent', { agentRole: 'worker', parentAgentSessionId: 'retire-lead', workerTerminal: true, lifecycleState: 'exited', title: 'Second finished worker with an equally long name', model: 'example-model-v9-preview-2030-12-31-experimental-build', meta: { machine: 'fixture-remote-builder-02', machineName: 'Fixture remote builder 02' } }),
      card('retire-live', 'running', { agentRole: 'worker', parentAgentSessionId: 'retire-lead', workerTerminal: false, title: 'live worker keeps its own readable name', model: 'example-model-v9-preview-2030-12-31-experimental-build', meta: { machine: 'fixture-remote-builder-02', machineName: 'Fixture remote builder 02' } }),
    ];
  }

  async function captureRetire(page) {
    const posts = [];
    await page.route('**/api/sessions/workers/retire', async (route) => {
      posts.push(route.request().postDataJSON());
      await json(route, { retired: [], refused: [] });
    });
    return posts;
  }

  test('Clear N finished posts {lead}; absent with no finished workers', async ({ page }) => {
    await openHome(page, retireWorkerCards());
    const posts = await captureRetire(page);
    const content = page.locator('#status-content');
    await expect(content.locator('[data-home-worker-toggle="retire-lead"]')).toContainText('3 workers · 1 working · 2 done');
    const clear = content.locator('[data-retire-lead="retire-lead"]');
    await expect(clear).toHaveText('Clear 2 finished');
    await assertQuietClearFinishedUx(page, test.info(), { selector: '#status-content [data-retire-lead="retire-lead"]', expectedLabel: 'Clear 2 finished' });
    await clear.click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toEqual({ lead: 'retire-lead' });
  });

  test('no Clear button when no worker is finished', async ({ page }) => {
    await openHome(page, [
      card('retire-lead', 'running'),
      card('retire-live', 'running', { agentRole: 'worker', parentAgentSessionId: 'retire-lead', workerTerminal: false }),
    ]);
    await expect(page.locator('#status-content [data-home-worker-toggle="retire-lead"]')).toBeVisible();
    await expect(page.locator('#status-content .home-worker-clear')).toHaveCount(0);
  });

  test('x retires one finished worker; none on live rows; a live row body still opens detail', async ({ page }) => {
    await openHome(page, retireWorkerCards());
    const posts = await captureRetire(page);
    const content = page.locator('#status-content');
    await expect(content.locator('[data-retire-worker="retire-live"]')).toHaveCount(0);
    await content.locator('[data-retire-worker="retire-done1"]').click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toEqual({ ids: ['retire-done1'] });
    await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
    // The row body of a LIVE worker keeps opening the ordinary detail view (only the EXITED worker
    // rows are diverted, covered by the exited/live worker tests below).
    await content.locator('.session-row[data-open-session="retire-live"] .session-title').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    expect(posts.length).toBe(1);
  });

  // Native subagent rows nest under the
  // phone lead beside delegate workers and open their read-only child transcript.
  function nativeSubagentsFixture() {
    return {
      truncated: 0,
      items: [
        { key: 'claude:a1', id: 'a1', provider: 'claude', parentId: null, depth: 1, label: 'Explore repo', kind: 'Explore', model: 'claude-sonnet-5-5', status: 'running' },
        { key: 'claude:a2', id: 'a2', provider: 'claude', parentId: 'a1', depth: 2, label: 'Read docs', kind: 'general-purpose', model: '', status: 'done' },
      ],
    };
  }

  function nativeMixedCards(workerExtra = {}) {
    return [
      card('ns-lead', 'running', { title: 'ns lead', nativeSubagents: nativeSubagentsFixture() }),
      card('ns-w1', 'running', { agentRole: 'worker', parentAgentSessionId: 'ns-lead', title: 'delegate one', model: 'example-model-v9', ...workerExtra }),
    ];
  }

  test('native: mixed lead reads "3 agents · 2 working · 1 done"; native rows nest with chips', async ({ page }) => {
    await openHome(page, nativeMixedCards());
    const content = page.locator('#status-content');
    const toggle = content.locator('[data-home-worker-toggle="ns-lead"]');
    await expect(toggle).toContainText('3 agents · 2 working · 1 done');
    const a1 = content.locator('.home-worker-rows .native-subagent-row[data-native-key="claude:a1"]');
    await expect(a1).toBeVisible();
    await expect(a1).toContainText('Explore repo');
    await expect(a1.locator('.model-chip')).toHaveCount(1);
    const a2 = content.locator('.home-worker-rows .native-subagent-row[data-native-key="claude:a2"]');
    await expect(a2).toHaveAttribute('data-depth', '2');
    await expect(a2).toContainText('Done');
    await expect(content.locator('.session-row[data-open-session="ns-w1"]')).toContainText('delegate one');
    await expect(content.locator('.session-row[data-open-session="ns-w1"] .model-chip')).toHaveCount(1);
    // Native rows are not sessions: the running section top level still holds only the lead's row.
    await expect(content.locator('[data-home-section="running"] > .section-rows > .session-row')).toHaveCount(1);
  });

  test('native: a native-only lead reads "2 subagents"', async ({ page }) => {
    await openHome(page, [card('ns-lead', 'running', { title: 'ns lead', nativeSubagents: nativeSubagentsFixture() })]);
    await expect(page.locator('#status-content [data-home-worker-toggle="ns-lead"]')).toContainText('2 subagents ·');
    // Desktop parity (_workerParentToggleHtml counts every terminal kid): a finished native item is clearable.
    await expect(page.locator('#status-content [data-retire-lead="ns-lead"]')).toHaveText('Clear 1 finished');
  });

  test('native: keyboard activation opens the child transcript and phone Back closes it', async ({ page }) => {
    const cards = nativeMixedCards();
    cards[0].nativeSubagents.items.push({ key: 'codex:mobile-child', id: 'mobile-child', provider: 'codex', parentId: 'a1', depth: 2, label: 'Codex child', kind: 'worker', model: 'gpt-5-codex', status: 'running' });
    const api = await openHome(page, cards);
    await page.setViewportSize({ width: 360, height: 664 });
    let mutationRequests = 0;
    await page.route('**/api/sessions/workers/retire', async (route) => {
      mutationRequests += 1;
      await json(route, { retired: [], refused: [] });
    });
    await page.evaluate(() => {
      window.__nativeReviewFormSubmits = 0;
      document.addEventListener('submit', () => { window.__nativeReviewFormSubmits += 1; }, true);
    });
    const row = page.locator('#status-content [data-native-review-lead="ns-lead"][data-native-review-key="claude:a1"]');
    await row.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#native-subagent-review')).toBeVisible();
    await expect(page.locator('#native-subagent-review')).toContainText('Phone claude child transcript marker');
    await assertSafeTranscriptMarkup(page);
    expect(await page.evaluate(() => window.__nativeReviewFormSubmits)).toBe(0);
    expect(mutationRequests).toBe(0);
    const submitPrevented = await page.evaluate(() => {
      const host = document.getElementById('native-subagent-review');
      const form = document.createElement('form'); form.method = 'post'; form.action = '/api/sessions/workers/retire';
      const submit = document.createElement('button'); submit.type = 'submit'; form.append(submit); host.append(form);
      let event;
      host.addEventListener('submit', (value) => { event = value; }, { capture: true, once: true });
      form.requestSubmit(submit); form.remove();
      return event?.defaultPrevented === true;
    });
    expect(submitPrevented).toBe(true);
    expect(mutationRequests).toBe(0);
    await expect(page.locator('#native-subagent-review .native-review-subtitle')).toContainText('Claude · claude-sonnet-5-5 · running');
    // Phone parity — one footer status line plus Refresh, and the conversation-turn markup.
    await expect(page.locator('#native-subagent-review .native-review-footer button')).toHaveCount(1);
    await expect(page.locator('#native-subagent-review .native-review-footnote')).toHaveText('Read only · tool activity hidden');
    const phoneContent = page.locator('#native-subagent-review .native-review-content');
    await expect(phoneContent.locator('section.prompt-turn')).toHaveCount(1);
    await expect(page.locator('#native-subagent-review details.native-review-raw, #native-subagent-review .native-review-source')).toHaveCount(0);
    await expect(page.locator('#native-subagent-review [data-review-previous], #native-subagent-review [data-review-next], #native-subagent-review .native-review-ordinal')).toHaveCount(0);
    await expect(page.locator('#native-subagent-review .native-review-close')).toBeVisible();
    const controlsFit = await page.locator('#native-subagent-review .native-review-footer button').evaluateAll((buttons) =>
      buttons.every((button) => { const box = button.getBoundingClientRect(); return box.left >= 0 && box.right <= document.documentElement.clientWidth; }));
    expect(controlsFit).toBe(true);
    await page.locator('#native-subagent-review').screenshot({ path: test.info().outputPath('native-subagent-review-phone.png') });
    const phoneTurn = phoneContent.locator('section.prompt-turn').last();
    await expect(phoneTurn).toHaveClass(/expanded/);
    await expect(phoneTurn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'true');
    // The phone turn body really shows: public/m/app.css hides it unless the turn is expanded.
    await expect(phoneTurn.locator('.prompt-turn-response')).toBeVisible();
    await phoneTurn.locator('.prompt-turn-header').click();
    await expect(phoneTurn).not.toHaveClass(/expanded/);
    await expect(phoneTurn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'false');
    await expect(phoneTurn.locator('.prompt-turn-response')).toBeHidden();
    await phoneTurn.locator('.prompt-turn-header').press('Enter');
    await expect(phoneTurn).toHaveClass(/expanded/);
    await expect(phoneTurn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'true');
    await expect(phoneTurn.locator('.prompt-turn-response')).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow).toBe(false);
    expect(api.nativeSubagentRequests()).toHaveLength(1);
    expect(api.nativeSubagentRequests()[0].cursor).toBe('');
    expect(api.nativeSubagentRequests()[0].hasCursor).toBe(false);
    await page.evaluate(() => history.back());
    await expect(page.locator('#native-subagent-review')).toBeHidden();
    const codexRow = page.locator('#status-content [data-native-review-lead="ns-lead"][data-native-review-key="codex:mobile-child"]');
    await codexRow.click();
    await expect(page.locator('#native-subagent-review')).toContainText('Phone codex child transcript marker');
    await expect(page.locator('#native-subagent-review .native-review-subtitle')).toContainText('Codex · gpt-5-codex · running');
    await expectVisibleNativeChildMessage(page, 'Phone codex child transcript marker', test.info());
    await page.locator('#native-subagent-review').screenshot({ path: test.info().outputPath('native-subagent-review-phone-codex.png') });
    await page.evaluate(() => window.__CTM_MOBILE_TEST__.invalidatePrivateState());
    await expect(page.locator('#native-subagent-review')).toBeHidden();
    await expect(page.locator('#native-subagent-review')).not.toContainText('Phone codex child transcript marker');
    await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
  });

  test('native: expired cursor Refresh reports unavailable source and Retry recovers manually', async ({ page }) => {
    const api = await openHome(page, nativeMixedCards(), {
      nativeSubagentHandler: async (route, request) => {
        if (request.requestNumber === 1) return json(route, { code: 'cursor_expired' }, 409);
        if (request.requestNumber === 2) return json(route, { error: 'review_unavailable', code: 'review_unavailable', message: 'Source unavailable' }, 503);
        return json(route, {
          version: 1, readOnly: true,
          child: { key: 'claude:a1', id: 'a1', leadId: 'ns-lead', provider: 'claude', kind: 'Explore', label: 'Explore repo', model: 'claude-sonnet-5-5', status: 'running' },
          state: 'ready', messages: [{ id: 'phone-retry', role: 'assistant', text: 'Phone manual retry recovered', timestamp: null, metadata: {} }], nextCursor: null,
          range: { startByte: 0, endByte: 31, snapshotBytes: 31 },
          coverage: { skippedRecords: 0, malformedRecords: 0, partialTail: false, atSnapshotEnd: true },
        });
      },
    });
    await page.locator('#status-content [data-native-review-lead="ns-lead"][data-native-review-key="claude:a1"]').click();
    await expect(page.locator('#native-subagent-review .native-review-error')).toContainText('snapshot expired');
    await expect(page.locator('#native-subagent-review [data-review-retry]')).toHaveCount(0);
    expect(api.nativeSubagentRequests()).toHaveLength(1);
    await page.locator('#native-subagent-review [data-review-refresh]').click();
    await expect(page.locator('#native-subagent-review .native-review-error')).toHaveText('This child transcript is currently unavailable. Retry when ready.');
    expect(api.nativeSubagentRequests()).toHaveLength(2);
    expect(api.nativeSubagentRequests().every((request) => !request.hasCursor)).toBe(true);
    await expect(page.locator('#native-subagent-review [data-review-retry]')).toBeVisible();
    await page.locator('#native-subagent-review [data-review-retry]').click();
    await expect(page.locator('#native-subagent-review')).toContainText('Phone manual retry recovered');
    expect(api.nativeSubagentRequests()).toHaveLength(3);
  });

  test('native: semantic content fails closed when DOMPurify is unavailable', async ({ page }) => {
    await openHome(page, nativeMixedCards());
    await page.evaluate(() => { window.DOMPurify = undefined; });
    await page.locator('#status-content [data-native-review-lead="ns-lead"][data-native-review-key="claude:a1"]').click();
    await expect(page.locator('#native-subagent-review .native-review-status')).toContainText('Secure transcript rendering is unavailable');
    await expect(page.locator('#native-subagent-review .review-msg')).toHaveCount(0);
    await expect(page.locator('#native-subagent-review .native-review-content')).not.toContainText('Phone claude child transcript marker');
  });

  test('native: Clear finished posts both the workers retire and the native clear', async ({ page }) => {
    await openHome(page, nativeMixedCards({ workerTerminal: true, lifecycleState: 'exited' }));
    const retirePosts = [];
    const clearPosts = [];
    await page.route('**/api/sessions/workers/retire', async (route) => {
      retirePosts.push(route.request().postDataJSON());
      await json(route, { retired: [], refused: [] });
    });
    await page.route('**/api/sessions/ns-lead/native-subagents/clear', async (route) => {
      clearPosts.push(route.request().postDataJSON());
      await json(route, { ok: true, clearedAtMs: Date.now() });
    });
    const content = page.locator('#status-content');
    await content.locator('[data-retire-lead="ns-lead"]').click();
    await expect.poll(() => retirePosts.length).toBe(1);
    await expect.poll(() => clearPosts.length).toBe(1);
    expect(retirePosts[0]).toEqual({ lead: 'ns-lead' });
  });

  test('native: a native label is escaped, never HTML', async ({ page }) => {
    await openHome(page, [card('ns-lead', 'running', {
      title: 'ns lead',
      nativeSubagents: { truncated: 0, items: [{ key: 'claude:x', id: 'x', provider: 'claude', parentId: null, depth: 1, label: '<img src=x onerror=1>', kind: 'Explore', model: '', status: 'running' }] },
    })]);
    const content = page.locator('#status-content');
    await expect(content.locator('.native-subagent-row[data-native-key="claude:x"]')).toContainText('<img src=x onerror=1>');
    await expect(content.locator('.native-subagent-row img')).toHaveCount(0);
  });

  test('an open detail of a worker that leaves the list closes onto its lead', async ({ page }) => {
    // The worker here is a LIVE one -- an exited worker row opens the read-only transcript
    // dialog instead of the detail view, so it can no longer hold an open detail of its own.
    let withWorker = true;
    const all = retireWorkerCards();
    await openHome(page, all, {
      standupHandler: async (route) => json(route, {
        generatedAt: new Date().toISOString(),
        counts: { running: 2, needs_you: 0, recent: 2 },
        lanes: [],
        sessions: withWorker ? all : all.filter((c) => c.id !== 'retire-live'),
      }),
    });
    await page.locator('#status-content .session-row[data-open-session="retire-live"] .session-title').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-title')).toContainText('live worker');
    withWorker = false;
    await page.locator('#refresh-btn').dispatchEvent('click');
    await expect(page.locator('#detail-title')).toContainText('retire lead');
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await page.locator('#detail-back').click();
    await expect(page.locator('#status-content .session-row[data-open-session="retire-live"]')).toHaveCount(0);
  });

  // The phone's openDetail() asks the viewer first -- an EXITED routed worker card opens the shared
  // read-only transcript dialog against /api/sessions/<workerId>/worker-transcript/messages, while a
  // live worker (or any other card) keeps today's detail view.
  function workerTranscriptCards() {
    return [
      card('wpt-lead', 'running', { title: 'wpt lead' }),
      card('wpt-done', 'recent', {
        agentRole: 'worker', parentAgentSessionId: 'wpt-lead', workerTerminal: true,
        lifecycleState: 'exited', model: 'claude-sonnet-5', title: 'exited worker',
      }),
      card('wpt-live', 'running', { agentRole: 'worker', parentAgentSessionId: 'wpt-lead', workerTerminal: false, title: 'live worker' }),
    ];
  }

  function workerTranscriptBody(workerId, { status = 'Exited' } = {}) {
    return {
      version: 1, readOnly: true,
      child: { leadId: workerId, key: `claude:${workerId}`, id: workerId, provider: 'claude', label: null, model: 'claude-sonnet-5', status },
      state: 'ready',
      messages: [{ id: 'phone-worker-1', role: 'assistant', text: 'Phone worker transcript marker', timestamp: '2026-10-17T02:00:00.000Z', metadata: { v: 1, kind: 'reasoning' } }],
      nextCursor: null,
      range: { startByte: 0, endByte: 29, snapshotBytes: 29 },
      coverage: { skippedRecords: 0, malformedRecords: 0, partialTail: false, atSnapshotEnd: true },
    };
  }

  test('worker: tapping an exited worker opens the read-only transcript; phone Back closes it', async ({ page }) => {
    const requests = [];
    await page.route('**/worker-transcript/messages*', async (route) => {
      const requestUrl = new URL(route.request().url());
      requests.push({ pathname: requestUrl.pathname, cursor: requestUrl.searchParams.get('cursor'), hasCursor: requestUrl.searchParams.has('cursor') });
      await json(route, workerTranscriptBody('wpt-done'));
    });
    await openHome(page, workerTranscriptCards());
    const content = page.locator('#status-content');
    await expect(content.locator('[data-home-worker-toggle="wpt-lead"]')).toContainText('2 workers');

    await content.locator('.session-row[data-open-session="wpt-done"] .session-title').click();
    const dialog = page.locator('#native-subagent-review');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('#native-subagent-review-title')).toHaveText('exited worker');
    await expect(dialog).toContainText('Phone worker transcript marker');
    await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
    expect(requests).toEqual([{ pathname: '/api/sessions/wpt-done/worker-transcript/messages', cursor: null, hasCursor: false }]);
    await dialog.screenshot({ path: test.info().outputPath('worker-transcript-phone.png') });

    await page.evaluate(() => history.back());
    await expect(page.locator('#native-subagent-review')).toBeHidden();
    await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
  });

  test('worker: tapping a live worker still opens the existing detail view', async ({ page }) => {
    const requests = [];
    await page.route('**/worker-transcript/messages*', async (route) => {
      requests.push(route.request().url());
      await json(route, workerTranscriptBody('wpt-live', { status: 'running' }));
    });
    await openHome(page, workerTranscriptCards());
    const content = page.locator('#status-content');
    await content.locator('.session-row[data-open-session="wpt-live"] .session-title').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-title')).toContainText('live worker');
    await expect(page.locator('#native-subagent-review')).toBeHidden();
    expect(requests).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Phone active-row reveal.
//
// The phone list (#app-main) installs the shared desktop module
// (public/js/sidebar-active-reveal.js) a second time with a phone row lookup
// (public/m/active-row-reveal.js). These tests drive it through the real app — standup reorder +
// #refresh-btn — never against the module alone, so they prove the phone wiring, not the module.
// ---------------------------------------------------------------------------------------------
test.describe('Phone active-row reveal', () => {
  const SPLIT = { width: 1100, height: 800 };
  const NARROW = { width: 390, height: 664 };
  // 30 running rows. Position i is (i + 1) s old and Running sorts by lastAgentOutputAt desc
  // (public/js/session-home-buckets.js compareWithinBucket), so the rendered order IS the array
  // order: A shows run-01..run-30 (run-20 at index 19), B reverses it (run-20 at index 10).
  const IDS_A = Array.from({ length: 30 }, (_, i) => `run-${String(i + 1).padStart(2, '0')}`);
  const IDS_B = [...IDS_A].reverse();
  // C reverses the list but trades run-20 (index 10 after the reverse) back to index 19, where it
  // sits in A: the DOM is rebuilt under a row that does not move (the "already visible" batch
  // case below), and every other row still does.
  const IDS_C = IDS_B.map((id, i) => (i === 10 ? IDS_B[19] : i === 19 ? IDS_B[10] : id));
  const ORDERS = { A: IDS_A, B: IDS_B, C: IDS_C };
  const runIndex = (order, id) => ORDERS[order].indexOf(id);

  function feedSessions(order, extra = []) {
    return [
      ...ORDERS[order].map((id, i) => card(id, 'running', {
        title: id,
        lastAgentOutputAt: ago((i + 1) * 1000),
        lastActivity: ago((i + 1) * 1000),
      })),
      ...extra,
    ];
  }

  // `feed.order` is read by the standup route handler at request time, so a test flips the order
  // and clicks #refresh-btn to make the list reorder.
  async function openPhone(page, viewport, extra = []) {
    const feed = { order: 'A' };
    const api = await routeMobileApi(page, {
      standupHandler: async (route) => json(route, {
        generatedAt: new Date().toISOString(),
        counts: { running: 30, needs_you: 0, recent: 0 },
        lanes: [],
        sessions: feedSessions(feed.order, extra),
      }),
    });
    await page.setViewportSize(viewport);
    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('#status-content .session-row').first()).toBeVisible();
    return { feed, api };
  }

  function rowSelector(id) {
    return `#app-main .mobile-view.active .session-row[data-open-session="${id}"]`;
  }

  // The row's box against the list's box, in page coordinates: what the module itself measures.
  function rowGeometry(page, id) {
    return page.evaluate((sessionId) => {
      const main = document.getElementById('app-main');
      const row = main && main.querySelector(`.mobile-view.active .session-row[data-open-session="${sessionId}"]`);
      if (!row) return null;
      const r = row.getBoundingClientRect();
      const m = main.getBoundingClientRect();
      return {
        top: r.top, bottom: r.bottom, height: r.height,
        centre: (r.top + r.bottom) / 2,
        mainTop: m.top, mainBottom: m.bottom, mainCentre: (m.top + m.bottom) / 2,
        scrollTop: main.scrollTop, clientHeight: main.clientHeight, scrollHeight: main.scrollHeight,
        fullyVisible: r.top >= m.top - 1 && r.bottom <= m.bottom + 1,
      };
    }, id);
  }

  function runningIndex(page, id) {
    return page.evaluate((sessionId) => Array
      .from(document.querySelectorAll('#status-content [data-home-section="running"] .session-row'))
      .findIndex((row) => row.dataset.openSession === sessionId), id);
  }

  // A DOM index is the render's own signal: it changes exactly when the standup order landed.
  async function waitForRunningIndex(page, id, index) {
    await page.waitForFunction(({ sessionId, want }) => Array
      .from(document.querySelectorAll('#status-content [data-home-section="running"] .session-row'))
      .findIndex((row) => row.dataset.openSession === sessionId) === want,
    { sessionId: id, want: index }, { polling: 'raf' });
  }

  const twoFrames = (page) => page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(null)));
  }));

  const isArmed = (page) => page.evaluate(() => window.CtmSidebarActiveReveal.armed());

  // Every write to #app-main's scroll offset, attributed by the writing frame's stack: the page's
  // own anchor (restoreScrollAnchor, app.js) writes a no-op on every render, the module's write is
  // the one under test, so only the module's own frames are counted here.
  async function installScrollTopSpy(page) {
    await page.evaluate(() => {
      const main = document.getElementById('app-main');
      const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
      window.__ctmScrollWrites = [];
      Object.defineProperty(Element.prototype, 'scrollTop', {
        configurable: true,
        enumerable: descriptor.enumerable,
        get: descriptor.get,
        set(value) {
          if (this === main) {
            window.__ctmScrollWrites.push({
              value: Number(value),
              module: String((new Error()).stack || '').includes('sidebar-active-reveal'),
              frame: window.__ctmFrameTs == null ? null : window.__ctmFrameTs,
            });
          }
          return descriptor.set.call(this, value);
        },
      });
    });
  }

  const scrollWrites = (page) => page.evaluate(() => (window.__ctmScrollWrites || []).map((w) => ({ ...w })));

  // A rAF callback's timestamp is the same for every callback of one animation frame, so tagging
  // each write with it is what "at most one write per animation frame" is measured against.
  async function installFrameSpy(page) {
    await page.evaluate(() => {
      window.__ctmFrameTs = null;
      const raf = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (callback) => raf((timestamp) => {
        window.__ctmFrameTs = timestamp;
        return callback(timestamp);
      });
    });
  }

  const revealSettled = (page, id) => expect.poll(async () => {
    const box = await rowGeometry(page, id);
    return !!box && box.fullyVisible;
  }).toBe(true);

  test('a list-origin tap does not arm; a visibility change then reveals the row a reorder moved away', async ({ page }) => {
    const { feed } = await openPhone(page, SPLIT);
    expect(await runningIndex(page, 'run-20')).toBe(runIndex('A', 'run-20'));

    // Put run-20 in view by hand (scroll only — no gesture), then tap the row itself: a selection
    // made inside the list is the user's own, exactly like a desktop sidebar click.
    await page.evaluate(() => {
      const main = document.getElementById('app-main');
      const row = main.querySelector('.mobile-view.active .session-row[data-open-session="run-20"]');
      const m = main.getBoundingClientRect();
      const r = row.getBoundingClientRect();
      main.scrollTop = Math.round(main.scrollTop + (r.top - m.top) - (m.height - r.height) / 2);
    });
    await page.locator('#status-content .session-row[data-open-session="run-20"]').click();
    await expect(page.locator('#status-content .session-row.selected[data-open-session="run-20"]')).toHaveCount(1);
    expect(await isArmed(page)).toBe(false);
    const before = await rowGeometry(page, 'run-20');
    expect(before.fullyVisible).toBe(true);

    feed.order = 'B';
    await page.locator('#refresh-btn').click();
    await waitForRunningIndex(page, 'run-20', runIndex('B', 'run-20'));
    await twoFrames(page);

    const moved = await rowGeometry(page, 'run-20');
    expect(moved.fullyVisible).toBe(false);
    // The phone's own anchor pins the section container, so the reorder alone must
    // not move the list: the reveal is what has to put the row back, and only when armed.
    expect(moved.scrollTop).toBe(before.scrollTop);

    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await twoFrames(page);
    const revealed = await rowGeometry(page, 'run-20');
    expect(revealed.fullyVisible).toBe(true);
    const maxOffset = Math.max(0, revealed.scrollHeight - revealed.clientHeight);
    if (revealed.scrollTop < maxOffset - 1) {
      expect(Math.abs(revealed.centre - revealed.mainCentre)).toBeLessThanOrEqual(2);
    }
  });

  test('a deep-linked (non-list origin) selection stays revealed across a reorder', async ({ page }) => {
    const { feed } = await openPhone(page, SPLIT);
    await page.evaluate(() => { location.hash = '#agent/run-20'; });
    await expect(page.locator('#status-content .session-row.selected[data-open-session="run-20"]')).toHaveCount(1);
    await revealSettled(page, 'run-20');
    expect(await isArmed(page)).toBe(true);

    feed.order = 'B';
    await page.locator('#refresh-btn').click();
    await waitForRunningIndex(page, 'run-20', runIndex('B', 'run-20'));
    // The module acts in the animation frame after the list's synchronous anchor restore.
    await revealSettled(page, 'run-20');
  });

  test('a touchstart inside the list disarms the reveal for the next reorder', async ({ page }) => {
    const { feed } = await openPhone(page, SPLIT);
    await page.evaluate(() => { location.hash = '#agent/run-20'; });
    await expect(page.locator('#status-content .session-row.selected[data-open-session="run-20"]')).toHaveCount(1);
    await revealSettled(page, 'run-20');
    await installScrollTopSpy(page);

    await page.evaluate(() => document.getElementById('app-main')
      .dispatchEvent(new TouchEvent('touchstart', { bubbles: true })));
    expect(await isArmed(page)).toBe(false);

    const before = await rowGeometry(page, 'run-20');
    feed.order = 'B';
    await page.locator('#refresh-btn').click();
    await waitForRunningIndex(page, 'run-20', runIndex('B', 'run-20'));
    await twoFrames(page);

    const after = await rowGeometry(page, 'run-20');
    expect(after.scrollTop).toBe(before.scrollTop);
    expect((await scrollWrites(page)).filter((write) => write.module)).toEqual([]);
  });

  test('narrow — the deep-linked row is revealed under the detail sheet and is in view after Back', async ({ page }) => {
    const { feed } = await openPhone(page, NARROW);
    await page.evaluate(() => { location.hash = '#agent/run-20'; });
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#status-content .session-row.selected[data-open-session="run-20"]')).toHaveCount(1);

    feed.order = 'B';
    await page.locator('#refresh-btn').dispatchEvent('click');
    await waitForRunningIndex(page, 'run-20', runIndex('B', 'run-20'));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await twoFrames(page);

    await page.locator('#detail-back').click();
    await expect(page.locator('#detail-view')).not.toHaveClass(/active/);
    await revealSettled(page, 'run-20');
  });

  test('a batch under an already-visible row costs zero module writes', async ({ page }) => {
    const { feed } = await openPhone(page, SPLIT);
    await page.evaluate(() => { location.hash = '#agent/run-20'; });
    await expect(page.locator('#status-content .session-row.selected[data-open-session="run-20"]')).toHaveCount(1);
    await revealSettled(page, 'run-20');
    expect(await isArmed(page)).toBe(true);
    await installScrollTopSpy(page);

    // C keeps run-20 at index 19 (the row does not move) while the rest of the list reverses, so a
    // full batch runs with the row already fully visible. run-11 lands at index 10, where run-20
    // sits in B: that index is what proves the rebuild really happened.
    feed.order = 'C';
    await page.locator('#refresh-btn').click();
    await waitForRunningIndex(page, 'run-11', runIndex('C', 'run-11'));
    await twoFrames(page);

    const after = await rowGeometry(page, 'run-20');
    expect(after).not.toBeNull();
    expect(after.fullyVisible).toBe(true);
    expect(runIndex('C', 'run-20')).toBe(runIndex('A', 'run-20'));
    const writes = await scrollWrites(page);
    // The module wrote nothing at all ...
    expect(writes.filter((write) => write.module)).toEqual([]);
    // ... and nothing else moved the list either: the phone's own restoreScrollAnchor re-pins its
    // running-section container on every render, which re-assigns the offset it just read (a no-op
    // write, same value). Any writer that actually moved #app-main would show up here as a value
    // different from the settled offset.
    expect(writes.every((write) => write.value === after.scrollTop)).toBe(true);
  });

  test('an open id with no rendered row writes nothing, throws nothing and does not move armed()', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(String((error && error.message) || error)));
    await openPhone(page, SPLIT, [card('ina-x', 'inactive', { title: 'ina x' })]);
    await installScrollTopSpy(page);
    const armedBefore = await isArmed(page);

    // Inactive is collapsed on load, so the open id has no row to reveal.
    await page.evaluate(() => { location.hash = '#agent/ina-x'; });
    await twoFrames(page);
    await twoFrames(page);

    expect(await page.evaluate(() => document
      .querySelectorAll('#status-content .session-row[data-open-session="ina-x"]').length)).toBe(0);
    expect((await scrollWrites(page)).filter((write) => write.module)).toEqual([]);
    expect(await isArmed(page)).toBe(armedBefore);
    expect(pageErrors).toEqual([]);
  });

  test('the module is live on /m/ and its log records an #app-main scroll', async ({ page }) => {
    await openPhone(page, NARROW);
    expect(await page.evaluate(() => typeof window.CtmSidebarActiveReveal?.install)).toBe('function');
    expect(await page.evaluate(() => typeof window.__ctmMobileActiveSessionId)).toBe('function');

    await page.evaluate(() => { document.getElementById('app-main').scrollTop = 50; });
    await expect.poll(() => page.evaluate(() => window.CtmSidebarActiveReveal
      .log().some((entry) => entry.scrollTop === 50 && typeof entry.source === 'string'))).toBe(true);
  });

  test('abuse — armed reorders write at most once per frame; a touchstart stops the next ones', async ({ page }) => {
    test.setTimeout(180000);
    // Each reorder is a full refresh (~0.3 s here: three mocked round trips plus the render), so the
    // counts are sized to prove the property (one module write per frame, then none once disarmed)
    // well inside the timeout on a loaded host, not to a full 300 rounds (measured 300 + 50 ≈ 150 s).
    const ARMED_ROUNDS = 60;
    const DISARMED_ROUNDS = 10;
    const { feed } = await openPhone(page, SPLIT);

    // Armed by a non-list origin (deep link), with run-20 below the fold.
    await page.evaluate(() => { location.hash = '#agent/run-20'; });
    await expect(page.locator('#status-content .session-row.selected[data-open-session="run-20"]')).toHaveCount(1);
    await revealSettled(page, 'run-20');
    expect(await isArmed(page)).toBe(true);

    await installFrameSpy(page);
    await installScrollTopSpy(page);

    for (let round = 0; round < ARMED_ROUNDS; round += 1) {
      const order = round % 2 === 0 ? 'B' : 'A';
      feed.order = order;
      // dispatchEvent: a real click's input synthesis costs ~0.4 s per round here, and this test
      // runs hundreds of them. The app's own click listener is what must run, and it does.
      await page.locator('#refresh-btn').dispatchEvent('click');
      await waitForRunningIndex(page, 'run-20', runIndex(order, 'run-20'));
    }
    await twoFrames(page);

    const armedWrites = (await scrollWrites(page)).filter((write) => write.module);
    const perFrame = new Map();
    for (const write of armedWrites) perFrame.set(write.frame, (perFrame.get(write.frame) || 0) + 1);
    const worstFrame = Math.max(0, ...perFrame.values());
    // eslint-disable-next-line no-console
    console.log(`[active-row abuse] armed rounds=${ARMED_ROUNDS} module writes=${armedWrites.length} worst frame=${worstFrame}`);
    expect(armedWrites.length).toBeGreaterThan(0);
    expect(worstFrame).toBeLessThanOrEqual(1);
    expect((await rowGeometry(page, 'run-20')).fullyVisible).toBe(true);

    await page.evaluate(() => document.getElementById('app-main')
      .dispatchEvent(new TouchEvent('touchstart', { bubbles: true })));
    expect(await isArmed(page)).toBe(false);
    const writesBeforeDisarmed = (await scrollWrites(page)).length;
    for (let round = 0; round < DISARMED_ROUNDS; round += 1) {
      const order = round % 2 === 0 ? 'A' : 'B';
      feed.order = order;
      await page.locator('#refresh-btn').dispatchEvent('click');
      await waitForRunningIndex(page, 'run-20', runIndex(order, 'run-20'));
    }
    await twoFrames(page);
    const disarmedWrites = (await scrollWrites(page)).slice(writesBeforeDisarmed).filter((write) => write.module);
    expect(disarmedWrites).toEqual([]);
    expect(await page.evaluate(() => window.CtmSidebarActiveReveal.armed())).toBe(false);
  });
});
