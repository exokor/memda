'use strict';

// Two layers:
//   1. lib/lead-route-preflight.js in isolation (injected supervisor/readiness/report/diagnostic),
//      which is where the verdict mapping, the proceed-exactly-as-today table and the report
//      contract are pinned.
//   2. lib/lead-model-switch-runtime.js's routed resolver, whose refusal must arrive BEFORE
//      `prepareLeadProfile` and before any park, and which must never probe a native request.

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { EventEmitter } = require('node:events');

const { createLeadRoutePreflight } = require('../lib/lead-route-preflight');
const { createLeadModelSwitchRuntime, ROUTE_REFUSAL_MESSAGES } = require('../lib/lead-model-switch-runtime');
const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
const { SAFE_MESSAGES } = require('../lib/model-proxy/upstream-outcome');
const { READINESS_BUDGET_MS } = require('../lib/session-create/proxy-route-readiness');

const PICK_ANOTHER = ' Pick another route or model.';
// The probe also names the wire it dialled and how many wires the route
// offers; a single-wire route is what makes a verdict reportable.
const INCAPABLE = {
  generation_succeeded: false,
  http_status: 400,
  probe_wire: 'openai-chat',
  route_wire_count: 1,
  failure: {
    class: 'terminal',
    code: 'probe_failed',
    http_status: 400,
    retry_after_ms: null,
    message: 'Generation probe failed',
    upstream_outcome: { kind: 'model_not_invocable', upstreamStatus: 400, upstreamCode: null, retryable: false },
  },
};

function moduleHarness(over = {}) {
  const reports = [];
  const diagnostics = [];
  const events = [];
  let tick = 1_000;
  const supervisor = Object.hasOwn(over, 'supervisor') ? over.supervisor : {
    isRunning: () => over.running !== false,
    start: () => (Object.hasOwn(over, 'start') ? over.start : { ok: true }),
    probeRouteGeneration: async (routeId, options) => {
      events.push(['probe', routeId, options]);
      tick += over.probeMs === undefined ? 250 : over.probeMs;
      if (over.probeThrows) throw new Error('the proxy admin channel refused the probe');
      return Object.hasOwn(over, 'probe') ? over.probe : { generation_succeeded: true, http_status: 200 };
    },
  };
  const readiness = Object.hasOwn(over, 'readiness') ? over.readiness : {
    waitForProxyHealth: async (budget, signal) => {
      events.push(['health', budget, signal]);
      if (over.healthThrows) throw new Error('oauth-proxy is not healthy');
    },
    pushRoutesIfNeeded: async (alias, signal) => { events.push(['push', alias, signal]); },
  };
  const preflight = createLeadRoutePreflight({
    getSupervisor: Object.hasOwn(over, 'getSupervisor') ? over.getSupervisor : () => supervisor,
    getReadiness: () => readiness,
    report: (body) => {
      reports.push(body);
      if (over.reportThrows) throw new Error('synchronous report failure');
      if (over.reportRejects) return Promise.reject(new Error('memda refused the verdict'));
      return Promise.resolve({ recorded: true });
    },
    diagnostic: (sessionId, kind, detail) => diagnostics.push({ sessionId, kind, detail }),
    now: () => tick,
  });
  const of = (kind) => diagnostics.filter((entry) => entry.kind === kind);
  return { preflight, reports, diagnostics, events, supervisor, readiness, of };
}

const args = (extra = {}) => ({ routeId: 'r1', modelId: 'anthropic.claude-opus-5-5', sessionId: 's1', ...extra });

describe('lead-route-preflight: the verdict', () => {
  test('a non-retryable model_not_invocable probe refuses with its own reason and a prose-free sentence', async () => {
    const h = moduleHarness({ probe: INCAPABLE });
    const result = await h.preflight(args());
    assert.deepEqual(result, {
      refusal: {
        ok: false,
        reason: 'target_model_not_invocable',
        message: SAFE_MESSAGES.model_not_invocable + PICK_ANOTHER,
      },
    });
    // Rule 1: exactly one probe, and it names the face the caller asked for.
    assert.deepEqual(h.events.filter(([kind]) => kind === 'probe'), [['probe', 'r1', { model: 'anthropic.claude-opus-5-5', timeoutMs: 30_000, face: undefined }]]);
  });

  test('a non-retryable model_not_found refuses as target_model_not_invocable with the not-found sentence', async () => {
    const h = moduleHarness({
      probe: {
        ...INCAPABLE,
        http_status: 404,
        failure: { ...INCAPABLE.failure, http_status: 404, upstream_outcome: { kind: 'model_not_found', upstreamStatus: 404, upstreamCode: null, retryable: false } },
      },
    });
    const result = await h.preflight(args());
    assert.deepEqual(result, {
      refusal: {
        ok: false,
        reason: 'target_model_not_invocable',
        message: SAFE_MESSAGES.model_not_found + PICK_ANOTHER,
      },
    });
    assert.equal(result.refusal.message, 'This route does not serve this model id. Pick another route or model.');
  });

  test('a non-retryable model_access_denied probe refuses with target_model_access_denied', async () => {
    const h = moduleHarness({
      probe: {
        ...INCAPABLE,
        failure: { ...INCAPABLE.failure, upstream_outcome: { ...INCAPABLE.failure.upstream_outcome, kind: 'model_access_denied', upstreamStatus: 403 } },
      },
    });
    const result = await h.preflight(args());
    assert.equal(result.refusal.ok, false);
    assert.equal(result.refusal.reason, 'target_model_access_denied');
    assert.equal(result.refusal.message, SAFE_MESSAGES.model_access_denied + PICK_ANOTHER);
  });

  test('a non-retryable invalid_prompt PROCEEDS: the probe\'s own request may be at fault', async () => {
    const h = moduleHarness({
      probe: { ...INCAPABLE, failure: { ...INCAPABLE.failure, upstream_outcome: { kind: 'invalid_prompt', upstreamStatus: 400, upstreamCode: null, retryable: false } } },
    });
    const result = await h.preflight(args());
    assert.deepEqual(result, { refusal: null });
    // Rule 3: only the kinds that prove the model cannot run are refused -- and rule 4 says a
    // non-refusal is never reported either (the probe ran, so the one diagnostic is still recorded).
    assert.deepEqual(h.reports, [], 'an invalid_prompt is not a verdict about the pair');
    assert.equal(h.of('lead-route-preflight').length, 1);
  });
});

describe('lead-route-preflight: everything else proceeds exactly as today', () => {
  const proceedCases = [
    ['retryable 429', () => moduleHarness({ probe: { ...INCAPABLE, http_status: 429, failure: { ...INCAPABLE.failure, upstream_outcome: { kind: 'rate_limit_exceeded', upstreamStatus: 429, upstreamCode: null, retryable: true } } } })],
    ['retryable 500', () => moduleHarness({ probe: { ...INCAPABLE, http_status: 500, failure: { ...INCAPABLE.failure, upstream_outcome: { kind: 'server_error', upstreamStatus: 500, upstreamCode: null, retryable: true } } } })],
    ['no upstream_outcome at all', () => moduleHarness({ probe: { generation_succeeded: false, http_status: 400, failure: { class: 'terminal', code: 'probe_failed', http_status: 400, retry_after_ms: null, message: 'Generation probe failed' } } })],
    ['http_status null (transport failure)', () => moduleHarness({ probe: { generation_succeeded: false, http_status: null, failure: { class: 'transient', code: 'probe_failed', http_status: null, retry_after_ms: null, message: 'Generation probe failed' } } })],
    ['a thrown probe', () => moduleHarness({ probeThrows: true })],
    ['a thrown waitForProxyHealth', () => moduleHarness({ healthThrows: true })],
    ['an admin-channel error ({ error: route_unknown })', () => moduleHarness({ probe: { error: 'route_unknown' } })],
    ['a supervisor without a probe at all', () => moduleHarness({ supervisor: { isRunning: () => true } })],
    ['no supervisor at all', () => moduleHarness({ supervisor: null })],
    ['a proxy that cannot be started', () => moduleHarness({ running: false, start: { ok: false, error: 'spawn failed' } })],
  ];

  for (const [label, build] of proceedCases) {
    test(`${label}: refusal null`, async () => {
      const h = build();
      const result = await h.preflight(args());
      assert.deepEqual(result, { refusal: null }, label);
      assert.deepEqual(h.reports, [], `${label}: nothing is reported for a non-verdict`);
    });
  }

  test('the unready-proxy and thrown-probe skips are diagnosed but never refuse', async () => {
    const unready = moduleHarness({ healthThrows: true });
    await unready.preflight(args());
    assert.equal(unready.of('lead-route-preflight').length, 1);
    assert.equal(unready.of('lead-route-preflight')[0].detail.skipped, 'proxy_unready');
    assert.equal(unready.events.some(([kind]) => kind === 'probe'), false, 'no probe is spent on an unready proxy');

    const threw = moduleHarness({ probeThrows: true });
    await threw.preflight(args());
    assert.equal(threw.of('lead-route-preflight').length, 1);
    assert.equal(threw.of('lead-route-preflight')[0].detail.skipped, 'probe_threw');
  });

  test('a supervisor that is not running is started once, then probed', async () => {
    const started = [];
    const probed = [];
    const h = moduleHarness({
      supervisor: {
        isRunning: () => false,
        start: () => { started.push('start'); return { ok: true }; },
        probeRouteGeneration: async (routeId, options) => {
          probed.push([routeId, options]);
          return { generation_succeeded: true, http_status: 200, probe_wire: 'anthropic-messages', route_wire_count: 1 };
        },
      },
    });
    const result = await h.preflight(args());
    assert.deepEqual(result, { refusal: null });
    assert.deepEqual(started, ['start']);
    assert.deepEqual(probed, [['r1', { model: 'anthropic.claude-opus-5-5', timeoutMs: 30_000, face: undefined }]]);
  });

  test('a supervisor whose start fails skips without probing', async () => {
    const probed = [];
    const h = moduleHarness({
      supervisor: {
        isRunning: () => false,
        start: () => ({ ok: false, error: 'spawn failed' }),
        probeRouteGeneration: async () => { probed.push(true); return { generation_succeeded: true, http_status: 200 }; },
      },
    });
    assert.deepEqual(await h.preflight(args()), { refusal: null });
    assert.deepEqual(probed, []);
    assert.equal(h.of('lead-route-preflight')[0].detail.skipped, 'proxy_unready');
  });

  test('a request superseded while the probe was in flight neither reports nor refuses', async () => {
    const controller = new AbortController();
    const h = moduleHarness({
      probe: INCAPABLE,
      getSupervisor: () => ({
        isRunning: () => true,
        probeRouteGeneration: async () => { controller.abort(); return INCAPABLE; },
      }),
    });
    assert.deepEqual(await h.preflight(args({ signal: controller.signal })), { refusal: null });
    assert.deepEqual(h.reports, [], 'a superseded verdict is never sent as a health hint');
    // The probe ran, so its one diagnostic is still recorded (with its timing) — the verdict is
    // evidence even when the caller supersedes the request.
    const recorded = h.of('lead-route-preflight');
    assert.equal(recorded.length, 1);
    assert.equal(typeof recorded[0].detail.probe_ms, 'number');
  });
});

describe('lead-route-preflight: the report and the diagnostic', () => {
  const OK_PROBE = { generation_succeeded: true, http_status: 200, probe_wire: 'anthropic-messages', route_wire_count: 1 };

  test('a success on a single-wire route reports ok:true once with outcome null', async () => {
    const h = moduleHarness({ probe: OK_PROBE });
    const result = await h.preflight(args());
    assert.deepEqual(result, { refusal: null });
    assert.deepEqual(h.reports, [{ route_id: 'r1', model: 'anthropic.claude-opus-5-5', ok: true, outcome: null, http_status: 200 }]);
  });

  test('a non-retryable failure reports ok:false with its kind and status, exactly once', async () => {
    const h = moduleHarness({ probe: INCAPABLE });
    const result = await h.preflight(args());
    assert.equal(result.refusal.ok, false);
    assert.equal(h.reports.length, 1);
    assert.deepEqual(h.reports, [{ route_id: 'r1', model: 'anthropic.claude-opus-5-5', ok: false, outcome: 'model_not_invocable', http_status: 400 }]);
  });

  test('a multi-wire route refuses locally but is NEVER reported', async () => {
    const multiWire = { ...INCAPABLE, probe_wire: 'openai-responses', route_wire_count: 2 };
    const h = moduleHarness({
      probe: { ...multiWire, failure: { ...multiWire.failure, upstream_outcome: { kind: 'model_not_found', upstreamStatus: 404, upstreamCode: null, retryable: false } } },
    });
    const result = await h.preflight(args({ face: 'responses' }));
    assert.equal(result.refusal.reason, 'target_model_not_invocable');
    assert.deepEqual(h.reports, [], 'a verdict that holds on one wire is not a verdict about the pair');
    // The verdict is still evidence: one diagnostic, naming the wire it was taken on.
    const [recorded] = h.of('lead-route-preflight');
    assert.equal(recorded.detail.wire, 'openai-responses');
    assert.equal(recorded.detail.kind, 'model_not_found');
  });

  test('a multi-wire SUCCESS is not reported either', async () => {
    const h = moduleHarness({ probe: { ...OK_PROBE, probe_wire: 'openai-responses', route_wire_count: 2 } });
    assert.deepEqual(await h.preflight(args({ face: 'responses' })), { refusal: null });
    assert.deepEqual(h.reports, []);
  });

  test('the diagnostic names the wire the probe dialled', async () => {
    const h = moduleHarness({ probe: OK_PROBE });
    await h.preflight(args({ face: 'anthropic' }));
    assert.equal(h.of('lead-route-preflight')[0].detail.wire, 'anthropic-messages');
  });

  test('a rejected report is diagnosed and never changes the verdict', async () => {
    const h = moduleHarness({ probe: INCAPABLE, reportRejects: true });
    const result = await h.preflight(args());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(result.refusal.reason, 'target_model_not_invocable');
    assert.equal(h.of('lead-route-health-report-failed').length, 1);
    assert.equal(h.of('lead-route-health-report-failed')[0].detail.message, 'memda refused the verdict');
  });

  test('a synchronous report throw is caught the same way', async () => {
    const h = moduleHarness({ probe: OK_PROBE, reportThrows: true });
    const result = await h.preflight(args());
    assert.deepEqual(result, { refusal: null });
    assert.equal(h.of('lead-route-health-report-failed').length, 1);
  });

  test('exactly one diagnostic per completed probe, carrying a numeric probe_ms and bounded strings', async () => {
    const longRoute = 'r'.repeat(400);
    const longModel = 'm'.repeat(400);
    const h = moduleHarness({ probe: INCAPABLE, probeMs: 1234 });
    await h.preflight({ routeId: longRoute, modelId: longModel, sessionId: 's1' });
    const recorded = h.of('lead-route-preflight');
    assert.equal(recorded.length, 1);
    const detail = recorded[0].detail;
    assert.equal(detail.probe_ms, 1234);
    assert.equal(typeof detail.probe_ms, 'number');
    assert.equal(detail.ok, false);
    assert.equal(detail.kind, 'model_not_invocable');
    assert.equal(detail.http_status, 400);
    // Long identity strings are truncated to the bounded vocabulary rather than copied through.
    assert.equal(detail.route_id, longRoute.slice(0, 120));
    assert.equal(detail.model, longModel.slice(0, 120));
    assert.ok(detail.route_id.length <= 120 && detail.model.length <= 120, 'diagnostic strings stay bounded');
  });

  test('the readiness budget the delegate path uses is the one spent on the health wait', async () => {
    const h = moduleHarness({ probe: { generation_succeeded: true, http_status: 200 } });
    await h.preflight(args());
    const health = h.events.find(([kind]) => kind === 'health');
    assert.equal(health[1], READINESS_BUDGET_MS);
  });
});

// ── Layer 2: the routed resolver ────────────────────────────────────────────────────────────────

const DEPLOYMENT = {
  version: 1, providerId: 'r1', routeId: 'r1', wireModelId: 'deepseek-v4p1-flash',
  identityId: 'deepseek-v4.1-flash', factsRevision: 'a'.repeat(64), protocol: 'openai-responses',
  contextTokens: 1_000_000, inputTokens: null, maxOutputTokens: 65_536, limitsSource: 'vendor',
  sourceKey: 'fixture', observedAt: '2026-10-28T00:00:00.000Z', inputModalities: ['text'],
  toolCalling: null, reasoningLevels: ['low', 'medium'],
};
const CATALOG = [{
  model_id: 'deepseek-v4.1-flash', display_name: 'DeepSeek V4.1 Flash', context_window: 1_000_000,
  routes: [{ model_id: 'deepseek-v4p1-flash', display_name: 'deepseek-v4p1-flash', provider_id: 'r1' }],
}];
// An AUTO commitment names an identity, never a route. The fixture identity is the
// catalog item's own identity id, which is deliberately NOT a wire model id and NOT a route id.
const AUTO_IDENTITY = 'deepseek/v4.1-flash';

// The committed choice is `{ identity_id, route }`. `body()` above is the
// explicit-pin body, so an auto body is that body with the identity in place of the pair.
function autoBody(h, extra = {}) {
  const body = { ...h.body(), identity_id: AUTO_IDENTITY, ...extra };
  delete body.model_id;
  delete body.route_id;
  return body;
}

function runtimeHarness(initial = {}) {
  const sessions = new Map();
  const calls = { park: [], wake: [], reports: [], probes: [], diagnostics: [], profiles: 0, choices: [], resolves: [] };
  const live = {
    id: 's1', type: 'pty', cmd: initial.cmd || 'claude', ptyProcess: { pid: 1 }, _claudeSessionId: 'resume-1',
    _launchEnvOverrides: {}, _modelProcessGeneration: 0, status: 'idle', waiting: false,
    blocking: false, waitingReason: '', generating: false,
  };
  sessions.set('s1', live);
  const requestOwner = async () => ({ revision: 0, intent: null });
  const modelStateRuntime = createCodingSessionModelRuntime({ getSession: (id) => sessions.get(id), requestOwner });
  const requestMemdaData = async (pathname, options = {}, timeoutMs) => {
    if (pathname.startsWith('/api/models/coding-catalog')) return { models: CATALOG, next_page_token: '' };
    if (pathname === '/api/models/route-health') {
      calls.reports.push({ pathname, options, timeoutMs });
      return { recorded: true };
    }
    // The ONE engine's HTTP face. `initial.choice` is the engine's answer for this
    // fixture; the default is the route the CATALOG fixture serves, with a failover reason so a test
    // can see the engine's own `chosen.reason` travel (route-rank.js: auto-failover-from:<provider>).
    if (pathname === '/api/models/choice/resolve') {
      calls.choices.push({ pathname, options, timeoutMs });
      if (Object.hasOwn(initial, 'choice')) {
        if (initial.choice instanceof Error) throw initial.choice;
        return initial.choice;
      }
      const route = CATALOG[0].routes[0];
      return {
        ok: true, route: route.provider_id, model: route.model_id, registry_id: `r1:${route.model_id}`,
        source: 'auto', excluded: [], offers: [],
        chosen: { registry_id: `r1:${route.model_id}`, route: route.provider_id, model: route.model_id, reason: 'auto-failover-from:anth-direct' },
      };
    }
    throw new Error(`unexpected Memda read: ${pathname}`);
  };
  const dbModule = {
    getSessionLeadEffort: () => null, setSessionLeadEffort: () => {}, deleteSessionLeadEffort: () => {},
    getSessionLeadRoute: () => null, setSessionLeadRoute: () => null, deleteSessionLeadRoute: () => 1,
    saveCodingModelProfile: async () => true,
    beginCodingModelTransition: async () => ({ ok: false, code: 'fixture_unused' }),
    advanceCodingModelTransition: async () => ({ changed: true }),
    commitCodingModelTransition: async () => ({ committed: true }),
  };
  const supervisor = {
    isRunning: () => true,
    start: () => ({ ok: true }),
    probeRouteGeneration: async (routeId, options) => {
      calls.probes.push([routeId, options]);
      return Object.hasOwn(initial, 'probe')
        ? initial.probe
        : { generation_succeeded: true, http_status: 200, probe_wire: 'anthropic-messages', route_wire_count: 1 };
    },
  };
  const readiness = {
    resolveRoute: async (args) => { calls.resolves.push(args); return { alias: 'r1', model: 'deepseek-v4p1-flash', deployment: DEPLOYMENT, routeMetadataRevision: 'f'.repeat(64) }; },
    waitForProxyHealth: async () => true,
    pushRoutesIfNeeded: async () => true,
  };
  const rt = createLeadModelSwitchRuntime({
    getSession: (id) => sessions.get(id),
    detectAgentType: (cmd) => (String(cmd).includes('claude') ? 'claude' : String(cmd).includes('codex') ? 'codex' : null),
    lifecycleResumeTarget: (session) => session._claudeSessionId || '',
    extractResumeTarget: require('../lib/session-history').extractResumeTarget,
    parkSession: async (id, opts) => { calls.park.push([id, opts]); return { ok: true }; },
    startDeferredRestoreSession: async () => { calls.wake.push(true); return true; },
    liveStatusForSession: (session) => session.status,
    isWaitingForInput: (_id, session) => session.waiting,
    isBlockingWaitingForInput: (_id, session) => session.blocking,
    waitingReasonForSession: (_id, session) => session.waitingReason,
    providerActivelyGenerating: (session) => session.generating,
    getHeadlessViewportRead: async () => ({ ok: true, text: 'screen' }),
    stripAnsi: (text) => text,
    broadcast: () => {},
    statusBus: new EventEmitter(),
    recordSessionDiagnostic: (sessionId, kind, detail) => calls.diagnostics.push({ sessionId, kind, detail }),
    requestMemdaData,
    dbModule,
    modelStateRuntime,
    requestOwner,
    prepareTargetPlan: async ({ sessionId, source }) => ({
      ok: true, generation: Number(source.processGeneration || 0) + 1,
      launchPlan: { sessionId, generation: Number(source.processGeneration || 0) + 1, agentType: 'claude' },
    }),
    prepareLeadProfile: async () => { calls.profiles += 1; return { fingerprint: 'f'.repeat(64), deployment: DEPLOYMENT, cliVersion: '1', adapterVersion: 'fixture', catalogPath: null, evidenceReceipt: 'fixture', contextEnv: {} }; },
    getDataDir: () => os.tmpdir(),
    // The REAL preflight (never stubbed here) is built from these two seams. This harness adds an
    // optional `preflight` spy so the exact argument the runtime hands the seam is observable.
    leadRouteDeps: {
      readiness, oauthProxySupervisor: supervisor,
      ...(typeof initial.preflight === 'function' ? { preflight: initial.preflight } : {}),
    },
  });
  const owner = modelStateRuntime.publicFields(sessions.get('s1')).model_owner;
  const body = (extra = {}) => ({
    client_request_id: 'c1',
    expected_owner: {
      ctmSessionId: owner.ctmSessionId, agentType: owner.agentType,
      providerSessionId: owner.providerSessionId, processGeneration: owner.processGeneration,
    },
    expected_intent_revision: 0,
    model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session', ...extra,
  });
  return { rt, calls, sessions, live, body };
}

describe('routed resolver: the probe runs before the profile is prepared', () => {
  test('a non-retryable probe refuses the switch and never prepares a profile or parks', async () => {
    const h = runtimeHarness({ probe: INCAPABLE });
    const res = await h.rt.request('s1', h.body());
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.equal(res.code, 'lead_route_invalid');
    assert.equal(res.reason, 'target_model_not_invocable');
    assert.equal(res.message, SAFE_MESSAGES.model_not_invocable + PICK_ANOTHER);
    assert.equal(h.calls.profiles, 0, 'prepareLeadProfile is never reached');
    assert.deepEqual(h.calls.park, [], 'the session is never parked');
    // The probe ran exactly once, against the picked (route, model) -- on Claude's own face.
    assert.deepEqual(h.calls.probes, [['r1', { model: 'deepseek-v4p1-flash', timeoutMs: 30_000, face: 'anthropic' }]]);
    // The stored request is failed with the same specific sentence.
    const request = h.rt.get('s1');
    assert.equal(request.state, 'failed');
    assert.equal(request.detail, SAFE_MESSAGES.model_not_invocable + PICK_ANOTHER);
    // The one diagnostic carries the probe's own timing.
    const recorded = h.calls.diagnostics.filter((entry) => entry.kind === 'lead-route-preflight');
    assert.equal(recorded.length, 1);
    assert.equal(typeof recorded[0].detail.probe_ms, 'number');
  });

  test('the runtime reports the verdict to Memda through requestMemdaData, fire-and-forget', async () => {
    const h = runtimeHarness({ probe: INCAPABLE });
    await h.rt.request('s1', h.body());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.calls.reports.length, 1);
    const [report] = h.calls.reports;
    assert.equal(report.pathname, '/api/models/route-health');
    assert.equal(report.options.method, 'POST');
    assert.equal(report.timeoutMs, 5000);
    assert.deepEqual(report.options.body, {
      route_id: 'r1', model: 'deepseek-v4p1-flash', ok: false, outcome: 'model_not_invocable', http_status: 400,
    });
  });

  test('a native pick never probes (no route id reaches the routed resolver)', async () => {
    const h = runtimeHarness();
    const res = await h.rt.request('s1', h.body({ model_id: 'claude-sonnet-5', scope: 'session' }));
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'native_model');
    assert.deepEqual(h.calls.probes, []);
    assert.equal(h.calls.reports.length, 0);
  });

  test('a routed request whose probe is merely retryable still reaches prepareLeadProfile', async () => {
    const h = runtimeHarness({
      probe: { ...INCAPABLE, http_status: 429, failure: { ...INCAPABLE.failure, upstream_outcome: { kind: 'rate_limit_exceeded', upstreamStatus: 429, upstreamCode: null, retryable: true } } },
    });
    const res = await h.rt.request('s1', h.body());
    assert.notEqual(res.reason, 'target_model_not_invocable');
    assert.equal(h.calls.profiles, 1, 'a retryable verdict proceeds exactly as today');
    void res;
  });

  test('the runtime probes the face the lead harness runs', async () => {
    const claude = runtimeHarness();
    await claude.rt.request('s1', claude.body());
    assert.equal(claude.calls.probes.length, 1);
    assert.equal(claude.calls.probes[0][1].face, 'anthropic', 'a Claude lead probes the Anthropic Messages face');

    const codex = runtimeHarness({ cmd: 'codex' });
    await codex.rt.request('s1', codex.body());
    assert.equal(codex.calls.probes.length, 1);
    assert.equal(codex.calls.probes[0][1].face, 'responses', 'a Codex lead probes the Responses face');
  });

  test('the face reaches the preflight seam the runtime calls', async () => {
    const claudeSeen = [];
    const claudeSpy = async (preflightArgs) => { claudeSeen.push(preflightArgs); return { refusal: null }; };
    const claude = runtimeHarness({ preflight: claudeSpy });
    await claude.rt.request('s1', claude.body());
    assert.equal(claudeSeen.length, 1);
    assert.equal(claudeSeen[0].face, 'anthropic');
    assert.equal(claudeSeen[0].routeId, 'r1');
    assert.equal(claudeSeen[0].modelId, 'deepseek-v4p1-flash');

    const codexSeen = [];
    const codexSpy = async (preflightArgs) => { codexSeen.push(preflightArgs); return { refusal: null }; };
    const codex = runtimeHarness({ cmd: 'codex', preflight: codexSpy });
    await codex.rt.request('s1', codex.body());
    assert.equal(codexSeen.length, 1, 'the Codex request reached the preflight seam exactly once');
    assert.equal(codexSeen[0].face, 'responses');
  });
});

describe('the Lead tab\'s auto commitment resolves through the ONE engine', () => {
  test('an auto commitment is asked of the engine and then switched on as an ordinary pin', async () => {
    const h = runtimeHarness();
    const res = await h.rt.request('s1', autoBody(h));
    // This file's harness stubs the durable transition claim (`fixture_unused`), so the switch stops
    // at that stage — which is AFTER everything the auto step owns. The auto commitment itself was
    // accepted and reached the ordinary machinery; nothing below depends on the later stage.
    assert.equal(res.code, 'fixture_unused', 'the auto step handed the request on rather than refusing it');
    // (1) the engine was asked exactly once, for THIS lead's wire, under the pinned purpose.
    assert.equal(h.calls.choices.length, 1);
    const [call] = h.calls.choices;
    assert.equal(call.pathname, '/api/models/choice/resolve');
    assert.equal(call.options.method, 'POST');
    assert.equal(call.timeoutMs, 8000);
    assert.deepEqual(call.options.body, { purpose: 'lead:claude', identity_id: AUTO_IDENTITY, route: 'auto' });
    // (2) the ENGINE's pair — never the identity id — is what the existing pin path validates, for
    // the wire this lead dials.
    assert.equal(h.calls.resolves.length, 1);
    assert.equal(h.calls.resolves[0].route, 'r1');
    assert.equal(h.calls.resolves[0].model, 'deepseek-v4p1-flash');
    assert.equal(h.calls.resolves[0].agent, 'claude');
    // (3) the engine's chosen route is what the switch carries: the request's own pair (what
    // session_lead_route stores and what the launch's --model override is), not the identity.
    const request = h.rt.get('s1');
    assert.equal(request.route_id, 'r1');
    assert.equal(request.model_id, 'deepseek-v4p1-flash');
    // (4) the engine's own reason survives (route-rank.js: auto-failover-from:<provider_id>).
    const chosen = h.calls.diagnostics.filter((d) => d.kind === 'lead-auto-route-chosen');
    assert.equal(chosen.length, 1);
    assert.equal(chosen[0].detail.reason, 'auto-failover-from:anth-direct');
    assert.equal(chosen[0].detail.identity_id, AUTO_IDENTITY);
    assert.equal(chosen[0].detail.route_id, 'r1');
    // (5) and the ordinary gates ran on that pair: the pre-park probe and the CLI profile.
    assert.equal(h.calls.probes.length, 1);
    assert.equal(h.calls.profiles, 1);
    assert.deepEqual(h.calls.park, [], 'nothing is parked before the (stubbed) transition claim is refused');
  });

  test("the engine's refusals keep today's words and touch nothing", async () => {
    const expected = [
      ['identity_unknown', ROUTE_REFUSAL_MESSAGES.model_not_in_catalog],
      ['route_unavailable', ROUTE_REFUSAL_MESSAGES.route_invalid],
      ['pin_not_servable', ROUTE_REFUSAL_MESSAGES.route_invalid],
    ];
    for (const [code, message] of expected) {
      const h = runtimeHarness({ choice: { ok: false, code, identity_id: AUTO_IDENTITY, excluded: [], offers: [] } });
      const res = await h.rt.request('s1', autoBody(h));
      assert.equal(res.ok, false, `${code} is refused`);
      assert.equal(res.status, 400);
      assert.equal(res.code, 'lead_route_invalid', 'the Lead switch keeps its own refusal code');
      assert.equal(res.reason, code, 'the engine code names the reason');
      assert.equal(res.message, message, `${code} keeps today's sentence`);
      assert.deepEqual(h.calls.park, [], 'nothing is parked');
      assert.deepEqual(h.calls.probes, [], 'no probe is spent');
      assert.equal(h.calls.profiles, 0);
      assert.equal(h.rt.get('s1'), null, 'no request entry is created');
    }
  });

  test('an unreachable engine refuses — it never falls back to a native model', async () => {
    const h = runtimeHarness({ choice: new Error('Memda returned 500') });
    const res = await h.rt.request('s1', autoBody(h));
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
    assert.equal(res.code, 'lead_route_invalid');
    assert.equal(res.reason, 'catalog_unavailable');
    assert.equal(res.message, ROUTE_REFUSAL_MESSAGES.catalog_unavailable);
    const failed = h.calls.diagnostics.filter((d) => d.kind === 'lead-auto-resolve-failed');
    assert.equal(failed.length, 1);
    assert.equal(h.calls.profiles, 0);
    assert.deepEqual(h.calls.probes, []);
  });

  test('a success with no concrete pair refuses rather than pinning nothing', async () => {
    const h = runtimeHarness({ choice: { ok: true, route: '  ', model: '', registry_id: null } });
    const res = await h.rt.request('s1', autoBody(h));
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'route_invalid');
    assert.equal(res.message, ROUTE_REFUSAL_MESSAGES.route_invalid);
    assert.deepEqual(h.calls.probes, []);
    assert.equal(h.calls.profiles, 0);
  });

  test("an explicit pin and a native pick never ask the engine (today's path, unchanged)", async () => {
    const pinned = runtimeHarness();
    await pinned.rt.request('s1', pinned.body());
    assert.equal(pinned.calls.choices.length, 0, 'an explicit (route, model) is not an auto commitment');
    assert.equal(pinned.rt.get('s1').route_id, 'r1');
    const native = runtimeHarness();
    const res = await native.rt.request('s1', native.body({ model_id: 'claude-sonnet-5' }));
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'native_model');
    assert.equal(native.calls.choices.length, 0, 'a native pick is refused before any engine call');
  });
});

describe('runtime route refusal catalogue', () => {
  let messages;
  beforeEach(() => { messages = require('../lib/lead-model-switch-runtime').ROUTE_REFUSAL_MESSAGES; });

  test('the two new reasons are the preflight message, so no table entry is required', () => {
    // The preflight always supplies its own sentence; the table's fallback never runs for these
    // reasons (asserted here so a future reader does not "fix" a non-problem by adding keys).
    assert.equal(Object.hasOwn(messages, 'target_model_not_invocable'), false);
    assert.equal(Object.hasOwn(messages, 'target_model_access_denied'), false);
  });
});
