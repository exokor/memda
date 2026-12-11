// @ts-check
//
// The phone wake-and-worker-notice banner:
// the phone's wake banner tells the truth about a stale `waking → deferred` snapshot instead of
// inventing a refusal, prints the server's wakeFailure only when it is this wake's verdict
// and names the computer the card actually lives on rather than a hard-coded Mac.
//
// These cases moved out of tests/rendering/scenarios/mobile-pwa.spec.js, which is at its frozen size
// ceiling ("frozen files only shrink"), so this file boots its own server (installRenderIsolation)
// and carries the harness the cases use -- `json`, `conditionalIdentityJson`, `captureRouteAnswer`,
// `pushStandupChanged`, `asleepClaudeCard`, `mobileSessionRow`, `mobileDocumentReviewFixture` and
// `routeMobileApi` -- copied from that file.
//
// One deliberate difference from that copy's source: the three Memda proxy stubs (`/api/memda/alerts`,
// `/api/memda/chat/history`, `/api/memda/skills`) are NOT carried over, because no wake-banner case
// opens the Memda page and a literal spelling the project directory in a NEW test file is a
// new site for tools/layout-literal-lint.js, whose ledger lint/layout-literal-baseline.json is shrink-only.

const { test, expect } = require('@playwright/test');
const path = require('path');
const fs = require('fs');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
const { fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
const { buildPhoneAccessHealth } = require('../../../lib/phone-access-health');
const { computeJsonEtag } = require('../../../lib/api/conditional-json'); // the tag the server mints
installRenderIsolation(test);
const { headerFitReport, expectHeaderFitInvariants } = require('./mobile-session-header-fit.helpers.js');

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

test.describe('Mobile PWA wake banner', () => {
  // A `waking → deferred` regression with NO wakeFailure is a stale list
  // snapshot, not a refusal. The phone keeps the waking banner, asks for one more look at the truth,
  // and prints the failure only when the server states one.
  test('a stale waking → deferred without a stated failure keeps Waking, then a live card shows Ready', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const cards = [asleepClaudeCard({ lifecycleState: 'waking', status: 'resuming' })];
    const apiRoutes = await routeMobileApi(page, {
      auth: { scopes: ['read', 'respond', 'create'], stepUpFresh: false },
      standupSessions: cards,
    });
    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'asleep-claude').click();
    await expect(page.locator('#detail-controls')).toContainText('Waking on this computer…');
    const refreshesBefore = apiRoutes.standupRequests();
    Object.assign(cards[0], { lifecycleState: 'deferred', status: 'unknown' });
    await pushStandupChanged(page);
    await expect(page.locator('#detail-control-status')).toHaveText('');
    await expect(page.locator('#detail-controls')).not.toContainText("Couldn't wake it");
    await expect(page.locator('#detail-controls')).toContainText('Waking on this computer…');
    await expect(page.locator('[data-detail-activate]')).toBeDisabled();
    // One standup refresh is requested through the existing coalescing path.
    await expect.poll(() => apiRoutes.standupRequests()).toBeGreaterThan(refreshesBefore);
    Object.assign(cards[0], { restoreDeferred: false, restore_deferred: false, terminalLive: true, lifecycleState: 'live', status: 'idle' });
    await pushStandupChanged(page);
    await expect(page.getByText('Ready — Claude is live on this computer.')).toBeVisible();
    await expect(page.locator('#detail-controls')).not.toContainText("Couldn't wake it");
  });

  // The failure is printed ONLY when the fresh card carries a
  // wakeFailure whose epoch is at or after the wake epoch the phone watched; a later live card clears it.
  test('a waking → deferred with a stated wakeFailure says it could not wake, and a later live card clears it', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const wakeEpoch = Date.now() - 5_000;
    const cards = [asleepClaudeCard({ lifecycleState: 'waking', status: 'resuming', wakeEpoch })];
    await routeMobileApi(page, {
      auth: { scopes: ['read', 'respond', 'create'], stepUpFresh: false },
      standupSessions: cards,
    });
    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'asleep-claude').click();
    await expect(page.locator('#detail-controls')).toContainText('Waking on this computer…');
    Object.assign(cards[0], { lifecycleState: 'deferred', status: 'unknown', wakeFailure: { epoch: wakeEpoch, reason: 'not_started', at: new Date().toISOString() } });
    await pushStandupChanged(page);
    await expect(page.locator('#detail-control-status')).toHaveText("Couldn't wake it — try again.");
    await expect(page.locator('[data-detail-activate]')).toBeEnabled();
    await expect(page.locator('[data-detail-activate]')).toHaveText('Activate');
    Object.assign(cards[0], { restoreDeferred: false, restore_deferred: false, terminalLive: true, lifecycleState: 'live', status: 'idle', wakeFailure: null });
    await pushStandupChanged(page);
    await expect(page.locator('#detail-controls')).not.toContainText("Couldn't wake it");
    await expect(page.getByText('Ready — Claude is live on this computer.')).toBeVisible();
  });

  // The banner names the card's own computer and never a hard-coded "Mac".
  test('the wake banner names the card\'s own computer, never a hard-coded Mac', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const cards = [asleepClaudeCard({ machine: 'box-alpha-7', machineName: 'box-alpha-7' })];
    await routeMobileApi(page, {
      auth: { scopes: ['read', 'respond', 'create'], stepUpFresh: false },
      standupSessions: cards,
    });
    await page.goto(`${getBaseURL()}/m/`);
    await mobileSessionRow(page, 'asleep-claude').click();
    await expect(page.locator('#detail-controls')).toContainText('Asleep on box-alpha-7');
    // The visible label is the one verb; the full words (the machine) live in aria-label.
    await expect(page.locator('[data-detail-activate]')).toHaveText('Activate');
    await expect(page.locator('[data-detail-activate]')).toHaveAttribute('aria-label', 'Activate on box-alpha-7');
    Object.assign(cards[0], { lifecycleState: 'waking', status: 'resuming' });
    await pushStandupChanged(page);
    await expect(page.locator('#detail-controls')).toContainText('Waking on box-alpha-7…');
    await expect(page.locator('#detail-controls')).not.toContainText('Mac');
  });
});

// ── session header ────
//    The session header drops to a 60 px bar, and the TITLE and the PATH share one 44 px row (the same
//    shape the landscape header uses, landscape.css:130-155, applied in portrait) — two stacked 44 px
//    targets would need >= 88 px, so one row is what keeps the bar at 61 px while every session-screen
//    target stays at the repo's 44 px floor.
//    The path is cut in the MIDDLE: the head ellipsizes, the tail (the last segment, the worktree name)
//    never shrinks. Header half of public/m/session-chrome.css + CTMSessionChrome.headerMetaHtml
//    (rendered by app.js's updateDetailChrome). Reuses this file's routeMobileApi fixture and the same
//    session-row open flow the cases above use.
const DEMO_WORKTREE = '/Users/test/ws/app/.claude/worktrees/demo-feature';
const DEMO_TITLE = 'claude · ~/ws/app/.claude/worktrees/demo-feature';

test.describe('Phone session header', () => {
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

  for (const [label, viewport] of [['390x844', { width: 390, height: 844 }], ['375x667', { width: 375, height: 667 }]]) {
    test(`the header is 60 px and the worktree name never shrinks (@ ${label})`, async ({ page }) => {
      await openDemoSession(page, viewport);

      // The session header is 60-62 px tall.
      const topbar = await page.locator('#detail-view > .detail-topbar').boundingBox();
      expect(topbar.height, `header height ${topbar.height} in [60,62]`).toBeGreaterThanOrEqual(60);
      expect(topbar.height, `header height ${topbar.height} in [60,62]`).toBeLessThanOrEqual(62);

      // .meta-tail is "demo-feature", fully visible; .meta-head ellipsizes.
      const geo = await page.evaluate(() => {
        const measure = (el) => {
          const r = el.getBoundingClientRect();
          return {
            left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height,
            scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
          };
        };
        const head = document.querySelector('#detail-meta .meta-head');
        const tail = document.querySelector('#detail-meta .meta-tail');
        return {
          viewportWidth: window.innerWidth,
          head: { ...measure(head), text: head.textContent, textOverflow: getComputedStyle(head).textOverflow },
          tail: { ...measure(tail), text: tail.textContent },
        };
      });
      expect(geo.tail.text, 'the tail is the worktree name').toBe('demo-feature');
      expect(geo.tail.scrollWidth, 'the tail does not shrink (no ellipsis)').toBeLessThanOrEqual(geo.tail.clientWidth);
      expect(geo.tail.right, 'the tail is fully inside the viewport').toBeLessThanOrEqual(geo.viewportWidth + 0.5);
      expect(geo.tail.left, 'the tail starts inside the viewport').toBeGreaterThanOrEqual(-0.5);
      expect(geo.head.textOverflow, 'the head ellipsizes').toBe('ellipsis');

      // The toggle's title holds the full agent · path.
      const title = await page.locator('#detail-meta-toggle').getAttribute('title');
      expect(title, 'the toggle title holds the full path').toContain('~/ws/app/.claude/worktrees/demo-feature');
      expect(title).toBe(DEMO_TITLE);

      // The title and the path toggle sit on ONE row — their vertical centres are within 2 px —
      // they never overlap horizontally, and each target is >= 44 px tall (the repo's floor).
      const titleRect = await page.locator('#detail-title').boundingBox();
      const toggleRect = await page.locator('#detail-meta-toggle').boundingBox();
      expect(titleRect.height, 'the title target is >= 44 px').toBeGreaterThanOrEqual(44);
      expect(toggleRect.height, 'the path toggle target is >= 44 px').toBeGreaterThanOrEqual(44);
      const titleCentre = titleRect.y + titleRect.height / 2;
      const toggleCentre = toggleRect.y + toggleRect.height / 2;
      expect(Math.abs(titleCentre - toggleCentre), 'title and path share one row (centres within 2 px)').toBeLessThanOrEqual(2);
      const horizontalOverlap = Math.min(titleRect.x + titleRect.width, toggleRect.x + toggleRect.width) - Math.max(titleRect.x, toggleRect.x);
      expect(horizontalOverlap, 'the title and the path toggle do not overlap horizontally').toBeLessThanOrEqual(0);
    });
  }

  // On one row a long title must give way to the path, never push it
  // out. A 50-character title at 375x667 (the narrow phone): the title ellipsizes inside its 55 % cap
  // and .meta-tail, the worktree name, is still fully visible.
  //
  // "the tail last": the tail is capped at 100 % of #detail-meta, never a smaller share, so the
  // head (agent + leading folders) absorbs all the shrinking first. Measured with a 60 % cap:
  // the tail clipped to 47 px of its 64 px at 375 while the head still had 31 px.
  const LONG_TITLE = 'a-very-long-session-title-that-keeps-going-and-going-x';
  test('a long title must not squeeze .meta-tail "demo-feature" out of view', async ({ page }) => {
    expect(LONG_TITLE.length).toBeGreaterThanOrEqual(50);
    await openDemoSession(page, { width: 375, height: 667 }, { title: LONG_TITLE });

    const geo = await page.evaluate(() => {
      const h2 = document.querySelector('#detail-title');
      const head = document.querySelector('#detail-meta .meta-head');
      const tail = document.querySelector('#detail-meta .meta-tail');
      const tr = h2.getBoundingClientRect();
      const tailRect = tail.getBoundingClientRect();
      return {
        viewportWidth: window.innerWidth,
        title: {
          text: h2.textContent, scrollWidth: h2.scrollWidth, clientWidth: h2.clientWidth,
          height: tr.height, textOverflow: getComputedStyle(h2).textOverflow,
        },
        head: { scrollWidth: head.scrollWidth, clientWidth: head.clientWidth },
        tail: { text: tail.textContent, scrollWidth: tail.scrollWidth, clientWidth: tail.clientWidth, right: tailRect.right },
      };
    });
    expect(geo.title.text, 'the long title renders in the header').toBe(LONG_TITLE);
    expect(geo.title.scrollWidth, 'the long title is wider than its box (so it ellipsizes)').toBeGreaterThan(geo.title.clientWidth);
    expect(geo.title.textOverflow, 'the long title has an ellipsis style').toBe('ellipsis');
    expect(geo.title.height, 'the title row stays 44 px').toBeGreaterThanOrEqual(44);
    expect(geo.tail.text, 'the tail is still the worktree name').toBe('demo-feature');
    expect(geo.tail.scrollWidth, 'the worktree name is fully visible beside the long title').toBeLessThanOrEqual(geo.tail.clientWidth);
    expect(geo.tail.right, 'the worktree name stays inside the viewport').toBeLessThanOrEqual(geo.viewportWidth + 0.5);
    await expect(page.locator('#detail-meta-toggle')).toHaveAttribute('title', DEMO_TITLE);
  });

  // A squeezed path head must never paint
  // HALF an ellipsis, and when the toggle is too narrow to hold "1.2em head + the WHOLE worktree name +
  // the caret" it drops the head entirely so the tail ("demo-feature") shows whole instead.
  // A real-CLI walk at 375x667 with a "Running" chip squeezed `.meta-head` to clientWidth 4 px — less
  // than one "…" — so Chromium painted a cropped sliver ("‹demo-feature"). An earlier fix
  // floored the head at a whole "…" (min-width 1.2em) but that frame then read "…demo-fe…", still
  // cropped-looking. The toggle is now a size container (`container-type: inline-size`); below the
  // width where a 1.2em head + the whole 10-char tail + the caret fit, an `@container` query hides the
  // head, so the tail is the whole "demo-feature".
  //
  // The squeeze in the spec: a 16-character title + a chip at least "Running"-wide. Asserted here:
  // `.meta-tail` is exactly "demo-feature" and unclipped (scrollWidth <= clientWidth); `.meta-head` is
  // either hidden (clientWidth 0) or at least one whole "…" wide.
  const SIXTEEN_CHAR_TITLE = 'sixteen-char-act'; // exactly 16 characters
  const SQUEEZE_SHOTS_DIR = path.resolve(__dirname, '..', '..', '..', '..', '.lane', 'phone-header', 'squeeze-shots');
  test('a squeezed path head never paints a half ellipsis', async ({ page }) => {
    expect(SIXTEEN_CHAR_TITLE.length).toBe(16);
    await openDemoSession(page, { width: 375, height: 667 }, {
      title: SIXTEEN_CHAR_TITLE,
      lifecycleState: 'live',
      status: 'running',
      restoreDeferred: false,
      restore_deferred: false,
    });

    // The state chip is at least as wide as "Running" (the verdict chip that squeezes the toggle).
    const chipWidth = await page.locator('#detail-status').evaluate((el) => el.getBoundingClientRect().width);
    const geo = await page.evaluate(() => {
      const topbar = document.querySelector('#detail-view > .detail-topbar');
      const toggle = document.querySelector('#detail-meta-toggle');
      const head = document.querySelector('#detail-meta .meta-head');
      const tail = document.querySelector('#detail-meta .meta-tail');
      // Measure "…", "Running" and the tail's own natural width in the head's own computed font.
      const probe = document.createElement('span');
      probe.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap';
      const cs = getComputedStyle(head);
      probe.style.fontFamily = cs.fontFamily;
      probe.style.fontSize = cs.fontSize;
      probe.style.fontWeight = cs.fontWeight;
      document.getElementById('detail-meta').appendChild(probe);
      probe.textContent = '…';
      const ellipsisWidth = probe.getBoundingClientRect().width;
      probe.textContent = 'Running';
      const runningWidth = probe.getBoundingClientRect().width;
      probe.remove();

      // Text rects in the topbar vs every OTHER (non-ancestor, non-descendant) element rect: none may
      // intersect. A text leaf's own box is what is painted for a clipped, nowrap line.
      const visible = (el) => {
        const style = getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden';
      };
      const box = (el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
      };
      const all = [...topbar.querySelectorAll('*')].filter((el) => visible(el) && box(el).width > 0 && box(el).height > 0);
      const texts = all.filter((el) => el.children.length === 0 && (el.textContent || '').trim().length > 0);
      const isRelated = (a, b) => a === b || a.contains(b) || b.contains(a);
      const intersects = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5
        && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
      const collisions = [];
      for (const text of texts) {
        const textBox = box(text);
        for (const other of all) {
          if (isRelated(text, other)) continue;
          if (intersects(textBox, box(other))) {
            collisions.push({ text: text.id || String(text.className) || text.tagName, other: other.id || String(other.className) || other.tagName });
          }
        }
      }
      const view = document.getElementById('detail-view');
      return {
        headClientWidth: head.clientWidth,
        headDisplay: getComputedStyle(head).display,
        tailText: tail.textContent,
        tailScrollWidth: tail.scrollWidth,
        tailClientWidth: tail.clientWidth,
        toggleClientWidth: toggle.clientWidth,
        ellipsisWidth,
        runningWidth,
        collisions,
        viewOverflow: view.scrollWidth - view.clientWidth,
      };
    });

    expect(chipWidth, `the state chip (${chipWidth}px) is at least as wide as "Running" (${geo.runningWidth}px)`)
      .toBeGreaterThanOrEqual(geo.runningWidth);
    // The whole worktree name is shown — never a cut tail.
    expect(geo.tailText, '.meta-tail is the whole worktree name').toBe('demo-feature');
    expect(
      geo.tailScrollWidth,
      `.meta-tail is unclipped (scrollWidth ${geo.tailScrollWidth} <= clientWidth ${geo.tailClientWidth})`,
    ).toBeLessThanOrEqual(geo.tailClientWidth);
    // The head is either hidden (the container query dropped it) or at least one whole "…" wide.
    expect(
      geo.headClientWidth === 0 || geo.headClientWidth >= geo.ellipsisWidth,
      `.meta-head clientWidth ${geo.headClientWidth}px (display ${geo.headDisplay}) must be 0 or >= the "…" width ${geo.ellipsisWidth}px`,
    ).toBe(true);
    expect(geo.collisions, `topbar text rects must not intersect another element: ${JSON.stringify(geo.collisions)}`).toEqual([]);
    expect(geo.viewOverflow, '#detail-view has no horizontal overflow').toBeLessThanOrEqual(1);

    // Harness screenshot of the case (the lead reads the PNG; the assertions above are the proof).
    fs.mkdirSync(SQUEEZE_SHOTS_DIR, { recursive: true });
    await page.screenshot({ path: path.join(SQUEEZE_SHOTS_DIR, 'header-375x667-squeezed-head.png') });
  });
});

// ── phone notice foundation ────────
//    Every band in the session view now renders through the ONE notice foundation (asleep +
//    waking + resume banner, screen strip). These cases measure the problem this fixes: the
//    asleep banner is ONE 53 px notice row, and header + banner + tabs stay under 22 % of 844 px.
//    Reuses this file's routeMobileApi fixture and the mobileSessionRow open flow above.
test.describe('Phone notice foundation', () => {
  const LONG_BOX = 'box-alpha-7-long-name-that-wraps'; // >= 20 chars
  const META_BOX = `box-alpha-7-${'x'.repeat(52)}`;   // exactly 64 chars (meta/abuse case)
  const META_PATH = `/Users/test/ws/${'deep-folder-name/'.repeat(12)}`;
  const META_TITLE = 't'.repeat(120);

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

  async function topBlockMetrics(page) {
    return page.evaluate(() => {
      const rect = (el) => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, width: b.width, height: b.height }; };
      const view = document.getElementById('detail-view');
      const strip = document.getElementById('phone-screen-banner');
      const stripStyle = getComputedStyle(strip);
      return {
        block: document.getElementById('detail-messages').getBoundingClientRect().top - view.getBoundingClientRect().top,
        banner: rect(document.getElementById('detail-controls')),
        strip: { ...rect(strip), marginTop: parseFloat(stripStyle.marginTop), marginBottom: parseFloat(stripStyle.marginBottom) },
      };
    });
  }

  // Every visible, in-flow text element in the top bands vs every button in them.
  async function overflowReport(page) {
    return page.evaluate(() => {
      const view = document.getElementById('detail-view');
      const roots = [
        view.querySelector('.detail-topbar'),
        document.getElementById('detail-alert'),
        document.getElementById('detail-controls'),
        document.getElementById('detail-timeline-toggle'),
        document.getElementById('phone-screen-banner'),
      ].filter(Boolean);
      const texts = [];
      const buttons = [];
      const rectOf = (el) => { const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom }; };
      for (const root of roots) {
        for (const el of root.querySelectorAll('*')) {
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          const rect = rectOf(el);
          if (rect.right - rect.left <= 0 || rect.bottom - rect.top <= 0) continue;
          if (el.tagName === 'BUTTON' || el.tagName === 'A' || el.getAttribute('role') === 'button') {
            buttons.push({ sel: el.id || String(el.className) || el.tagName, rect });
            continue;
          }
          if (el.closest('button')) continue; // a button's own inner label is inside the button's rect
          if (el.children.length === 0 && (el.textContent || '').trim().length > 0) {
            texts.push({
              sel: String(el.className) || el.tagName,
              text: (el.textContent || '').slice(0, 60).trim(),
              rect, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, textOverflow: style.textOverflow,
            });
          }
        }
      }
      const intersects = (a, b) => Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left) > 0.5
        && Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top) > 0.5;
      const intersections = [];
      for (const t of texts) for (const b of buttons) if (intersects(t, b)) intersections.push({ text: t.sel, button: b.sel, sample: t.text });
      return { overflow: texts.filter((t) => t.scrollWidth > t.clientWidth + 1 && t.textOverflow !== 'ellipsis'), intersections, viewportWidth: window.innerWidth, detail: view.scrollWidth - view.clientWidth };
    });
  }

  const LONG_TRANSCRIPT = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 ? 'user' : 'assistant',
    agentLabel: 'Claude',
    text: `Transcript line ${i + 1} — a longer line so the scroller has real content to hold onto while the top bands are measured.`,
    timestamp: new Date(Date.UTC(2026, 10, 28, 12, i)).toISOString(),
  }));

  test('the asleep banner is one notice row and header + banner + tabs stay under 22 % of 844', async ({ page }) => {
    await openSession(page, { width: 390, height: 844 }, {
      card: { machine: 'box-alpha-7', machineName: 'box-alpha-7' },
      sessionMessages: LONG_TRANSCRIPT,
    });
    const metrics = await topBlockMetrics(page);
    expect(metrics.block, `top block ${metrics.block}px <= 0.22 * 844`).toBeLessThanOrEqual(0.22 * 844);
    expect(metrics.banner.height, `asleep banner ${metrics.banner.height}px <= 56`).toBeLessThanOrEqual(56);
    await expect(page.locator('#detail-controls')).toContainText('Asleep on box-alpha-7');
  });

  for (const [label, viewport] of [['390x844', { width: 390, height: 844 }], ['375x667', { width: 375, height: 667 }]]) {
    test(`nothing in the header, banner, tabs or strip overflows or runs under a button (@ ${label})`, async ({ page }) => {
      await openSession(page, viewport, {
        card: { machine: LONG_BOX, machineName: LONG_BOX, project: DEMO_WORKTREE, cwd: DEMO_WORKTREE },
        sessionMessages: LONG_TRANSCRIPT,
      });
      await showStrip(page);
      expect(LONG_BOX.length).toBeGreaterThanOrEqual(20);
      const report = await overflowReport(page);
      expect(report.overflow, `overflowing text: ${JSON.stringify(report.overflow)}`).toEqual([]);
      expect(report.intersections, `text/button intersections: ${JSON.stringify(report.intersections)}`).toEqual([]);
      expect(report.detail, '#detail-view has no horizontal overflow').toBeLessThanOrEqual(1);
    });
  }

  test('the Activate button is >= 44 px, names the box in aria-label, and one tap opens the activate path', async ({ page }) => {
    const { apiRoutes } = await openSession(page, { width: 390, height: 844 }, {
      card: { machine: 'box-alpha-7', machineName: 'box-alpha-7' },
    });
    const activate = page.locator('[data-detail-activate]');
    const box = await activate.boundingBox();
    expect(box.height, 'Activate is >= 44 px').toBeGreaterThanOrEqual(44);
    await expect(activate).toHaveText('Activate');
    await expect(activate).toHaveAttribute('aria-label', 'Activate on box-alpha-7');
    await activate.click();
    await expect.poll(() => apiRoutes.remotePayloads().length).toBe(1);
    expect(apiRoutes.remotePayloads()[0].message.type).toBe('session.activate');
    expect(apiRoutes.remotePayloads()[0].message.body.session_id).toBe('asleep-claude');
    // No passkey step-up: the existing activate path is unchanged.
    await expect(page.locator('#stepup-sheet')).toBeHidden();
  });

  test('the strip is <= 50 px with its margin, Open is >= 44 px, and Open still calls its handler', async ({ page }) => {
    await openSession(page, { width: 390, height: 844 }, { card: { machine: 'box-alpha-7', machineName: 'box-alpha-7' } });
    await showStrip(page);
    const metrics = await topBlockMetrics(page);
    expect(metrics.strip.height + metrics.strip.marginTop + metrics.strip.marginBottom, 'strip + margin <= 50 px').toBeLessThanOrEqual(50);
    const open = page.locator('#phone-screen-banner-open');
    const openBox = await open.boundingBox();
    expect(openBox.height, 'Open is >= 44 px').toBeGreaterThanOrEqual(44);
    await expect(open).toHaveText('Open');
    // Open still runs app.js's own click handler — CTMPromptCardTriggers.showTerminal(activeSessionId).
    await page.evaluate(() => {
      const triggers = window.CTMPromptCardTriggers;
      window.__ctmBannerOpenCalls = [];
      const original = triggers.showTerminal;
      triggers.showTerminal = function (id) { window.__ctmBannerOpenCalls.push(String(id || '')); return original.call(this, id); };
    });
    await open.click();
    await expect.poll(() => page.evaluate(() => window.__ctmBannerOpenCalls)).toEqual(['asleep-claude']);
    await expect(page.locator('#phone-screen-banner')).toBeHidden();
  });

  test('every visible in-flow child of #detail-view but the header, tabs, scroller and composer is a phone-notice', async ({ page }) => {
    await openSession(page, { width: 390, height: 844 }, {
      card: { machine: 'box-alpha-7', machineName: 'box-alpha-7' },
      sessionMessages: LONG_TRANSCRIPT,
    });
    await showStrip(page);
    const offenders = await page.evaluate(() => {
      const EXEMPT = new Set(['detail-topbar', 'detail-timeline-toggle', 'detail-messages', 'detail-composer']);
      const view = document.getElementById('detail-view');
      const out = [];
      for (const child of view.children) {
        const style = getComputedStyle(child);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        // "in-flow": the two .file-picker-input nodes are position:fixed and out of flow
        // (landscape.css:75 says so), and the grid never places them.
        if (style.position === 'fixed' || style.position === 'absolute') continue;
        const rect = child.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (child.classList.contains('detail-topbar') || EXEMPT.has(child.id)) continue;
        if (!child.classList.contains('phone-notice')) out.push(child.id || String(child.className));
      }
      return out;
    });
    expect(offenders, `in-flow children without .phone-notice: ${JSON.stringify(offenders)}`).toEqual([]);
  });

  test('meta (abuse) @ 320x568: a 64-char box, a 200-char path and a 120-char title keep the action and the transcript', async ({ page }) => {
    await openSession(page, { width: 320, height: 568 }, {
      card: { machine: META_BOX, machineName: META_BOX, project: META_PATH, cwd: META_PATH, title: META_TITLE },
      sessionMessages: LONG_TRANSCRIPT,
    });
    await showStrip(page);
    expect(META_BOX.length).toBe(64);
    expect(META_PATH.length).toBeGreaterThanOrEqual(200);
    expect(META_TITLE.length).toBe(120);

    const metrics = await page.evaluate(() => {
      const view = document.getElementById('detail-view');
      const activate = document.querySelector('[data-detail-activate]');
      const messages = document.getElementById('detail-messages');
      return {
        viewOverflow: view.scrollWidth - view.clientWidth,
        actionHeight: activate.getBoundingClientRect().height,
        messagesHeight: messages.clientHeight,
      };
    });
    expect(metrics.viewOverflow, '#detail-view has no horizontal overflow at 320').toBeLessThanOrEqual(1);
    expect(metrics.actionHeight, 'the action stays >= 44 px').toBeGreaterThanOrEqual(44);
    expect(metrics.messagesHeight, 'the transcript keeps >= 120 px').toBeGreaterThanOrEqual(120);
    // Even this 64-char-box / 200-char-path / 120-char-title frame cuts the path at most
    // once — the worktree name is never clipped beside a clipped head.
    const fitReport = await headerFitReport(page);
    expectHeaderFitInvariants(fitReport, 'one truncation (320x568 meta abuse)');
  });
});
