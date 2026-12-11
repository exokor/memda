// @ts-check
//
// The phone session header's path renders
// exactly ONE of rule 3's three forms (never a head sliver), the title shrinks LAST, and the screen strip's
// Open pill is inset inside the strip. Split out of mobile-wake-banner.spec.js (which sat at its 1500-line
// ceiling) so both files stay under the cap; the shared header-fit helpers live in
// ./mobile-session-header-fit.helpers.js.
//
// The fixture harness below (`json`, `conditionalIdentityJson`, `captureRouteAnswer`, `pushStandupChanged`,
// `asleepClaudeCard`, `mobileSessionRow`, `mobileDocumentReviewFixture`, `routeMobileApi`) is copied
// verbatim from mobile-wake-banner.spec.js, which in turn copied it from mobile-pwa.spec.js -- the repo's
// convention for a route-stubbed phone render spec.

const { test, expect } = require('@playwright/test');
const path = require('path');
const fs = require('fs');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
const { fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
const { buildPhoneAccessHealth } = require('../../../lib/phone-access-health');
const { computeJsonEtag } = require('../../../lib/api/conditional-json'); // the tag the server mints
installRenderIsolation(test);
const { headerFitReport, expectHeaderFitInvariants, META_FLOOR_SHARE, HEADER_FIT_SHOTS_DIR } =
  require('./mobile-session-header-fit.helpers.js');

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}
// The two
// identity reads are conditional on the real server, so the mocked ones are too — the same content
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
    project: '/Users/test/ws/project',
    cwd: '/Users/test/ws/project',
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
      cwd: payload.cwd || '/Users/test/ws/project',
      title: payload.title || 'Resumed session',
    }, 201);
  });
  await page.route('**/api/projects', (route) => options.projectsHandler ? options.projectsHandler(route) : json(route, [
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
    remoteStatusRequests: () => remoteStatusRequests,
    remotePayloads: () => remotePayloads.slice(),
    remoteSubmissionRequests: () => remoteSubmissionRequests,
    attachmentUploads: () => attachmentUploads.slice(),
    renamePayloads: () => renamePayloads.slice(),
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
    setupTestRequests: () => setupTestRequests,
    standupRequestUrls: () => standupRequestUrls.slice(),
    sessionMessagesRequests: () => sessionMessagesRequests,
  };
}

// ── header cases ─────────────────────
//    Reuses this file's routeMobileApi fixture and the same session-row open flow mobile-wake-banner.spec.js
//    uses. DEMO_WORKTREE is a deep worktree path the header has to fit.
const DEMO_WORKTREE = '/Users/test/ws/app/.claude/worktrees/demo-feature';

test.describe('Phone session header fit', () => {
  async function openDemoSession(page, viewport, cardOverrides = {}) {
    await page.setViewportSize(viewport);
    await routeMobileApi(page, {
      auth: { scopes: ['read', 'respond', 'create'], stepUpFresh: false },
      standupSessions: [asleepClaudeCard({ project: DEMO_WORKTREE, cwd: DEMO_WORKTREE, ...cardOverrides })],
    });
    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'asleep-claude').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-meta-toggle')).toBeVisible();
  }

  // ── title and path ───────────────────────────────
  //    Defect 2 "the title loses to the path": at 375x667 the title was cut to "app - de…" while the
  //    path kept its whole width and spare room. The title now shrinks LAST (its cap is the path floor
  //    JS measures), so it is whole whenever it fits beside the path floor. Defect 3 "the path is cut at
  //    both ends": the path now renders ONE of rule 3's three forms. Every case also runs the shared
  //    one-truncation invariants (expectHeaderFitInvariants) — at most one of .meta-head/.meta-tail cut,
  //    a visible head >= 6 characters, and a hidden head with a whole tail unless the path area itself
  //    is narrower than "…/" + the tail.
  const RUNNING_CARD = { lifecycleState: 'live', status: 'running', restoreDeferred: false, restore_deferred: false };
  const LONG_TITLE = 'a-sixty-character-session-title-that-keeps-going-and-on-and-on';
  const ABUSE_TITLE = 't'.repeat(120);
  const ABUSE_PATH = `/Users/test/ws/${'deep-folder-name/'.repeat(12)}`;

  function shootShot(page, name) {
    fs.mkdirSync(HEADER_FIT_SHOTS_DIR, { recursive: true });
    return page.screenshot({ path: path.join(HEADER_FIT_SHOTS_DIR, name) });
  }

  for (const [chip, overrides, shot] of [
    ['the asleep "deferred" chip', {}, 'title-last-375x667-asleep.png'],
    ['the "Running" chip', RUNNING_CARD, 'title-last-375x667-running.png'],
  ]) {
    test(`title-last @ 375x667: the title stays whole beside ${chip}`, async ({ page }) => {
      await openDemoSession(page, { width: 375, height: 667 }, { title: 'app - demo-feature', ...overrides });
      const report = await headerFitReport(page);
      expect(report.title.text, 'the header title is "app - demo-feature"').toBe('app - demo-feature');
      expect(
        report.title.scrollWidth,
        `the title is NOT cut (scrollWidth ${report.title.scrollWidth} <= clientWidth ${report.title.clientWidth}; cap ${report.titleMaxWidth})`,
      ).toBeLessThanOrEqual(report.title.clientWidth + 0.5);
      expect(report.form, 'the path shows form (b) or (c)').toMatch(/head|tail/);
      expect(report.tail.text, 'the tail is the worktree name').toBe('demo-feature');
      expect(
        report.tail.scrollWidth,
        `"demo-feature" is whole (scrollWidth ${report.tail.scrollWidth} <= clientWidth ${report.tail.clientWidth})`,
      ).toBeLessThanOrEqual(report.tail.clientWidth + 0.5);
      expectHeaderFitInvariants(report, `title-last (${chip})`);
      await shootShot(page, shot);
    });
  }

  test('title-last @ 390x844: the title stays whole and the path keeps "demo-feature" whole', async ({ page }) => {
    await openDemoSession(page, { width: 390, height: 844 }, { title: 'app - demo-feature' });
    const report = await headerFitReport(page);
    expect(report.title.scrollWidth, 'the title is NOT cut').toBeLessThanOrEqual(report.title.clientWidth + 0.5);
    expect(report.tail.scrollWidth, '"demo-feature" is whole').toBeLessThanOrEqual(report.tail.clientWidth + 0.5);
    expectHeaderFitInvariants(report, 'title-last (390x844)');
    await shootShot(page, 'title-last-390x844-asleep.png');
  });

  for (const [label, viewport] of [['390x844', { width: 390, height: 844 }], ['375x667', { width: 375, height: 667 }]]) {
    test(`long title @ ${label}: the title ellipsizes and the path floor stays <= 45 % of the block`, async ({ page }) => {
      expect(LONG_TITLE.length, 'the long-title case is >= 60 characters').toBeGreaterThanOrEqual(60);
      await openDemoSession(page, viewport, { title: LONG_TITLE });
      const report = await headerFitReport(page);
      expect(report.title.text, 'the long title renders in the header').toBe(LONG_TITLE);
      expect(report.title.scrollWidth, 'the long title ellipsizes').toBeGreaterThan(report.title.clientWidth);
      expect(report.title.textOverflow, 'the long title has an ellipsis style').toBe('ellipsis');
      expect(report.form, 'the path shows form (b) or (c)').toMatch(/head|tail/);
      expect(
        report.toggleShare,
        `the path takes ${(report.toggleShare * 100).toFixed(1)} % of the title block (<= 45 %)`,
      ).toBeLessThanOrEqual(META_FLOOR_SHARE + 0.01);
      expect(report.tail.scrollWidth, 'the worktree name is whole').toBeLessThanOrEqual(report.tail.clientWidth + 0.5);
      expectHeaderFitInvariants(report, `long title ${label}`);
      await shootShot(page, `long-title-${label}.png`);
    });
  }

  // Defect 3 across every header shape this file renders: the worktree states, the 16-char
  // squeeze (a "Running"-wide chip beside a 16-character title), the long-title states and the narrow
  // 320x568 frame the meta-abuse case below uses.
  for (const shotCase of [
    { label: 'app asleep @390x844', viewport: { width: 390, height: 844 }, card: {} },
    { label: 'app asleep @375x667', viewport: { width: 375, height: 667 }, card: {} },
    { label: 'app running @390x844', viewport: { width: 390, height: 844 }, card: RUNNING_CARD },
    { label: 'app running @375x667', viewport: { width: 375, height: 667 }, card: RUNNING_CARD },
    { label: '16-char title + running chip @375x667', viewport: { width: 375, height: 667 }, card: { title: 'sixteen-char-act', ...RUNNING_CARD } },
    { label: 'long title @390x844', viewport: { width: 390, height: 844 }, card: { title: LONG_TITLE } },
    { label: 'long title @375x667', viewport: { width: 375, height: 667 }, card: { title: LONG_TITLE } },
    { label: '120-char title + 200-char path @320x568', viewport: { width: 320, height: 568 }, card: { title: ABUSE_TITLE, project: ABUSE_PATH, cwd: ABUSE_PATH } },
  ]) {
    test(`one truncation: ${shotCase.label} cuts the path at most once`, async ({ page }) => {
      await openDemoSession(page, shotCase.viewport, shotCase.card);
      const report = await headerFitReport(page);
      expectHeaderFitInvariants(report, `one truncation (${shotCase.label})`);
    });
  }
});

// ── strip case ──────────────────────────
//    Reuses the open flow (deferred card + the phone test hook that arms the screen strip).
test.describe('Phone notice strip Open pill', () => {
  async function openSession(page, viewport, options = {}) {
    await page.setViewportSize(viewport);
    const cards = [asleepClaudeCard({
      lifecycleState: 'deferred',
      status: 'unknown',
      ...(options.card || {}),
    })];
    const apiRoutes = await routeMobileApi(page, {
      auth: { scopes: ['read', 'respond', 'create'], stepUpFresh: false },
      standupSessions: cards,
      sessionMessages: options.sessionMessages,
    });
    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'asleep-claude').click();
    await expect(page.locator('#detail-view')).toHaveClass(/active/);
    await expect(page.locator('#detail-controls')).toBeVisible();
    return { cards, apiRoutes };
  }

  // Arm the screen strip through the phone test hook (the way mobile-landscape.spec.js's showStrip does).
  async function showStrip(page) {
    await page.evaluate(() => {
      const id = window.__ctmMobileActiveSessionId ? window.__ctmMobileActiveSessionId() : null;
      window.__CTM_MOBILE_TEST__.handleWsMessage({ type: 'terminal-tail', id, interactive: { active: true, screenClass: 'menu' } });
    });
    await page.waitForSelector('#phone-screen-banner:not([hidden])');
  }

  // `.phone-notice--strip` pads 0 0 0 12px
  // and draws the strip's own 1 px border, so the 44 px Open button's border used to sit FLUSH against
  // the strip's right, top and bottom border and read as clipped at the strip edge. The button now draws
  // no chrome of its own; the visible pill is its ::before, inset 6 px, which keeps the pill's own border
  // >= 4 px inside the strip's border box on all three sides — like the Activate button in the banner.
  for (const [label, viewport] of [['390x844', { width: 390, height: 844 }], ['375x667', { width: 375, height: 667 }]]) {
    test(`strip @ ${label}: the Open pill sits >= 4 px inside the strip's border`, async ({ page }) => {
      await openSession(page, viewport, { card: { machine: 'box-alpha-7', machineName: 'box-alpha-7' } });
      await showStrip(page);
      const geo = await page.evaluate(() => {
        const strip = document.getElementById('phone-screen-banner');
        const open = document.getElementById('phone-screen-banner-open');
        const openStyle = getComputedStyle(open);
        const pillStyle = getComputedStyle(open, '::before');
        const stripStyle = getComputedStyle(strip);
        const openRect = open.getBoundingClientRect();
        const stripRect = strip.getBoundingClientRect();
        const px = (v) => parseFloat(v) || 0;
        return {
          strip: { top: stripRect.top, right: stripRect.right, bottom: stripRect.bottom, left: stripRect.left, height: stripRect.height },
          stripMargin: { top: px(stripStyle.marginTop), bottom: px(stripStyle.marginBottom) },
          stripBorder: { top: px(stripStyle.borderTopWidth), right: px(stripStyle.borderRightWidth), bottom: px(stripStyle.borderBottomWidth) },
          open: { top: openRect.top, right: openRect.right, bottom: openRect.bottom, left: openRect.left, height: openRect.height, borderWidth: openStyle.borderTopWidth, background: openStyle.backgroundColor },
          pill: {
            content: pillStyle.content,
            top: openRect.top + px(pillStyle.top),
            right: openRect.right - px(pillStyle.right),
            bottom: openRect.bottom - px(pillStyle.bottom),
            borderStyle: pillStyle.borderTopStyle,
            borderWidth: pillStyle.borderTopWidth,
            color: pillStyle.borderTopColor,
          },
        };
      });
      expect(geo.open.height, 'the Open hit box stays >= 44 px').toBeGreaterThanOrEqual(44);
      expect(
        geo.strip.height + geo.stripMargin.top + geo.stripMargin.bottom,
        `strip ${geo.strip.height} + margins ${geo.stripMargin.top}/${geo.stripMargin.bottom} <= 50 px`,
      ).toBeLessThanOrEqual(50);
      // The pill is real chrome (a border in the strip's own line colour), not an invisible box.
      expect(geo.pill.content, 'the pill is a ::before pseudo-element').toContain('""');
      expect(geo.pill.borderStyle, 'the pill draws a border').toBe('solid');
      expect(parseFloat(geo.pill.borderWidth), 'the pill border has a width').toBeGreaterThanOrEqual(1);
      // The pill sits >= 4 px inside the strip's border box, top/right/bottom.
      const inset = {
        top: geo.pill.top - (geo.strip.top + geo.stripBorder.top),
        right: (geo.strip.right - geo.stripBorder.right) - geo.pill.right,
        bottom: (geo.strip.bottom - geo.stripBorder.bottom) - geo.pill.bottom,
      };
      expect(inset.top, `the pill's top is ${inset.top} px inside the strip border (>= 4)`).toBeGreaterThanOrEqual(4);
      expect(inset.right, `the pill's right is ${inset.right} px inside the strip border (>= 4)`).toBeGreaterThanOrEqual(4);
      expect(inset.bottom, `the pill's bottom is ${inset.bottom} px inside the strip border (>= 4)`).toBeGreaterThanOrEqual(4);
      // The button itself stays flush (the hit box is the strip's full height) — only the pill is inset.
      expect(parseFloat(geo.open.borderWidth), 'the button draws no border of its own').toBe(0);
      // The tap still reaches app.js's handler.
      await page.evaluate(() => {
        const triggers = window.CTMPromptCardTriggers;
        window.__ctmBannerOpenCalls = [];
        const original = triggers.showTerminal;
        triggers.showTerminal = function (id) { window.__ctmBannerOpenCalls.push(String(id || '')); return original.call(this, id); };
      });
      await page.locator('#phone-screen-banner-open').click();
      await expect.poll(() => page.evaluate(() => window.__ctmBannerOpenCalls)).toEqual(['asleep-claude']);
      expect(inset, `strip insets ${JSON.stringify(inset)}`).toBeTruthy();
      fs.mkdirSync(HEADER_FIT_SHOTS_DIR, { recursive: true });
      await page.screenshot({ path: path.join(HEADER_FIT_SHOTS_DIR, `strip-open-${label}.png`) });
    });
  }
});
