'use strict';

// + (env half) — tests/auto-mode-launch-env.test.js
//
// a chat-translate route puts CLAUDE_CODE_AUTO_MODE_SERVER='0' +
//        CLAUDE_CODE_AUTO_MODE_MODEL=<route model> in the launch env on BOTH the routed lead
//        (prepareLeadRoute's Claude branch) and the routed worker (resolveWorkerLaunchParams).
// a passthrough route, the built-in anthropic-oauth alias, a native lead (with and
//        without a routed subagent pick) and a plain create launch carry NEITHER key.
// CTM_ROUTED_AUTO_MODE_SERVER_OFF='0' => neither key.
// the model value is the route's model — the same one ANTHROPIC_DEFAULT_SONNET_MODEL gets.
// Fail-closed pins: selectUpstream's null answer (an invalid/quarantined capability) and a
//        missing route/model add no keys.
//
// Hygiene: no process.env write at module scope (H-*); the flag is saved in before() and
// restored in after(), and every individual flip goes through withFlag()'s try/finally.
// Injected fakes only: no proxy, no network, no DB, no filesystem.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');

const { autoModeLaunchEnv } = require('../lib/session-create/auto-mode-launch-env');
const { prepareLeadRoute, prepareLeadWorkerProxy } = require('../lib/session-create/lead-route-launch');
const { resolveWorkerLaunchParams, resolveCreateLaunchParams } = require('../lib/create/resolve-launch-params');
const envFlags = require('../lib/env-flags');
const dbModule = require('../db-owner-client');

const SERVER_KEY = 'CLAUDE_CODE_AUTO_MODE_SERVER';
const MODEL_KEY = 'CLAUDE_CODE_AUTO_MODE_MODEL';
const FLAG = 'CTM_ROUTED_AUTO_MODE_SERVER_OFF';
const MODEL = 'deepseek-v4p1-flash';
const WORKER_TOKEN = `ctmw_${'7'.repeat(32)}`;
const FACTS_REVISION = 'a'.repeat(64);

// The lead token store is process-global (lib/session-create/native-lead-lifetime.js rebinds a
// token to exactly one session), so every fake registration mints its own.
let leadTokenCounter = 0;
const nextLeadToken = () => `ctml_${String(++leadTokenCounter).padStart(32, '0')}`;

// ── process.env discipline (H-*: never at module scope) ──────────────────────
let savedFlag;
before(() => { savedFlag = process.env[FLAG]; });
after(() => {
  if (savedFlag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = savedFlag;
});

async function withFlag(value, fn) {
  const previous = process.env[FLAG];
  if (value === undefined) delete process.env[FLAG];
  else process.env[FLAG] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[FLAG];
    else process.env[FLAG] = previous;
  }
}

/** Absent means absent: an own property holding `undefined` is not "no key" (it would still be
 *  spread onto the spawn env), so this checks both names are missing outright. */
function assertNoAutoModeKeys(env, label) {
  assert.equal(Object.hasOwn(env, SERVER_KEY), false, `${label}: ${SERVER_KEY} must be absent`);
  assert.equal(Object.hasOwn(env, MODEL_KEY), false, `${label}: ${MODEL_KEY} must be absent`);
}

// ── route fixtures ──────────────────────────────────────────────────────────
// The two shapes lib/model-proxy/routes.js#selectUpstream reads: a per-model worker capability
// record (it wins) and the route's own upstreamApis list (the fallback). No base_url anywhere —
// selectUpstream never sniffs one, and neither does the module under test.
function capability(overrides = {}) {
  return {
    model_id: MODEL,
    harness: 'claude-code',
    state: 'conformant',
    revision: 1,
    expires_at: '2030-01-01T00:00:00.000Z',
    generation_protocol: 'openai-chat',
    count_tokens_mode: 'upstream',
    max_output_tokens: 8192,
    reasoning_field: 'reasoning_content',
    // routes.js's validity filter requires `effort_params` to be null or a plain object.
    effort_params: null,
    ...overrides,
  };
}

const TRANSLATED_ROUTE = { alias: 'oss-chat', model: MODEL, upstreamApis: ['openai-chat'], workerCapabilities: [] };
const TRANSLATED_BY_CAPABILITY = { alias: 'oss-chat', model: MODEL, upstreamApis: ['anthropic-messages'], workerCapabilities: [capability()] };
const PASSTHROUGH_ROUTE = { alias: 'anthropic-face', model: MODEL, upstreamApis: ['anthropic-messages'], workerCapabilities: [] };
const QUARANTINED_ROUTE = { alias: 'oss-chat', model: MODEL, upstreamApis: ['openai-chat'], workerCapabilities: [capability({ state: 'quarantined' })] };
const BUILTIN_ROUTE = { alias: 'anthropic-oauth', model: MODEL, baseUrl: null, upstreamApis: ['anthropic-messages'], workerCapabilities: [] };

// ── the module itself ───────────────────────────────────────────────────────
test('a chat-translate route yields the pair, model = the route model', () => {
  assert.deepEqual(autoModeLaunchEnv({ route: TRANSLATED_ROUTE, model: MODEL }), {
    [SERVER_KEY]: '0',
    [MODEL_KEY]: MODEL,
  });
});

test('a capability record with the openai-chat protocol decides the transport too', () => {
  assert.deepEqual(autoModeLaunchEnv({ route: TRANSLATED_BY_CAPABILITY, model: MODEL }), {
    [SERVER_KEY]: '0',
    [MODEL_KEY]: MODEL,
  });
});

test('passthrough, built-in alias, no route and no model all yield {}', () => {
  for (const [label, route] of [['passthrough', PASSTHROUGH_ROUTE], ['built-in alias', BUILTIN_ROUTE]]) {
    assert.deepEqual(autoModeLaunchEnv({ route, model: MODEL }), {}, label);
  }
  assert.deepEqual(autoModeLaunchEnv({ route: null, model: MODEL }), {}, 'no route');
  assert.deepEqual(autoModeLaunchEnv({ route: TRANSLATED_ROUTE }), {}, 'no model');
  assert.deepEqual(autoModeLaunchEnv({ route: TRANSLATED_ROUTE, model: '' }), {}, 'empty model');
});

test('fail closed: an invalid (quarantined) capability yields {} even over an openai-chat route', () => {
  assert.deepEqual(autoModeLaunchEnv({ route: QUARANTINED_ROUTE, model: MODEL }), {});
});

test('CTM_ROUTED_AUTO_MODE_SERVER_OFF=0 yields {} for a chat-translate route', async () => {
  await withFlag('0', () => {
    assert.deepEqual(autoModeLaunchEnv({ route: TRANSLATED_ROUTE, model: MODEL }), {});
  });
});

test('both auto-mode-notice flags are registered through lib/env-flags.js, default ON', () => {
  for (const name of [FLAG, 'CTM_AUTO_MODE_NOTICE_CONTINUE']) {
    const entry = envFlags.listFlags().find((row) => row.name === name);
    assert.ok(entry, `${name} must be registered with lib/env-flags.js#registerFlag`);
    assert.equal(entry.kind, 'bool');
    assert.equal(entry.default, true, `${name} is default ON (the value !== '0' polarity)`);
  }
  // The registered default is what drives the reader when the variable is unset.
  assert.equal(envFlags.boolFlag(FLAG), true);
});

// ── the routed LEAD path ──────────────────────────────────────────────
const LEAD_DEPLOYMENT_BASE = {
  version: 1,
  providerId: 'r1',
  routeId: 'r1',
  wireModelId: MODEL,
  identityId: MODEL,
  factsRevision: FACTS_REVISION,
  protocol: 'openai-chat',
  contextTokens: 1000000,
  inputTokens: null,
  maxOutputTokens: 65536,
  limitsSource: 'vendor',
  sourceKey: 'test-vendor',
  observedAt: '2026-11-16T00:00:00.000Z',
  inputModalities: ['text'],
  toolCalling: null,
  reasoningLevels: [],
};

function leadDeps(routeAnswer) {
  return {
    supervisor: {
      DEFAULT_PORT: 3459,
      isRunning: () => true,
      registerLeadToken: async () => ({ ok: true, token: nextLeadToken() }),
      revokeLeadToken: async () => ({ ok: true }),
    },
    readiness: {
      resolveRoute: async ({ route, agent }) => ({ ...routeAnswer, alias: route, model: MODEL, agent, deployment: LEAD_DEPLOYMENT_BASE }),
      waitForProxyHealth: async () => true,
      pushRoutesIfNeeded: async () => {},
      probeUpstream: async () => {},
      profileLoader: async () => ({
        fingerprint: 'f'.repeat(64),
        factsRevision: FACTS_REVISION,
        catalogPath: '/tmp/ctm-auto-mode-launch-env.test-profile.json',
        artifactBytes: 32,
        effectiveContext: 950000,
        autoCompactThreshold: 900000,
        historyKinds: ['text'],
        nativeCompact: 'unsupported',
        evidenceReceipt: 'test-profile',
        contextEnv: {},
      }),
    },
    store: {
      setSessionLeadToken: async () => true,
      stageSessionLeadToken: async () => true,
      deleteSessionLeadToken: async () => 1,
    },
  };
}

async function launchRoutedLead(sessionId) {
  const outcome = await prepareLeadRoute(
    { sessionId, agent: 'claude', routeId: 'r1', model: MODEL, plannedGeneration: 1 },
    leadDeps(TRANSLATED_ROUTE),
  );
  assert.equal(outcome.ok, true, `the routed lead launch must succeed: ${JSON.stringify(outcome)}`);
  return outcome;
}

test('a routed Claude lead on a chat-translate route carries the pair', async () => {
  const { env } = await launchRoutedLead('ac1a-routed-lead');
  assert.equal(env[SERVER_KEY], '0');
  assert.equal(env[MODEL_KEY], MODEL);
  // the pinned classifier model IS the launch's own default model, not a second opinion.
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, MODEL);
});

test('a routed Claude lead on a passthrough route carries neither key', async () => {
  const outcome = await prepareLeadRoute(
    { sessionId: 'ac1b-routed-lead', agent: 'claude', routeId: 'r1', model: MODEL, plannedGeneration: 1 },
    leadDeps(PASSTHROUGH_ROUTE),
  );
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assertNoAutoModeKeys(outcome.env, 'passthrough routed lead');
});

test('flag 0 leaves a chat-translate routed lead env as today', async () => {
  await withFlag('0', async () => {
    const { env } = await launchRoutedLead('ac1c-routed-lead');
    assertNoAutoModeKeys(env, 'flag-off routed lead');
  });
});

test('a NATIVE lead (with and without a routed subagent pick) never carries the pair', async () => {
  for (const [label, pickRouteAlias] of [['native lead', undefined], ['native lead with routed pick', 'anthropic-oauth']]) {
    const sessionId = `ac1b-native-${label.replace(/\W+/g, '-')}`;
    const outcome = await prepareLeadWorkerProxy({
      sessionId,
      plannedGeneration: 1,
      providerThreadId: `thread-${sessionId}`,
      ...(pickRouteAlias ? { pickRouteAlias } : {}),
      launchArgs: [],
    }, {
      supervisor: {
        isRunning: () => true,
        registerLeadToken: async () => ({ ok: true, token: nextLeadToken() }),
        revokeLeadToken: async () => ({ ok: true }),
      },
      readiness: { waitForProxyHealth: async () => true, pushRoutesIfNeeded: async () => {} },
      store: { setSessionLeadToken: async () => true, deleteSessionLeadToken: async () => 1 },
      settingsClient: {
        prepare: async () => ({ ok: true, lease: { fingerprint: 'fp-native', settingsRef: 'ref-native', release: async () => {} } }),
      },
      getNativeBaseUrl: () => 'https://127.0.0.1:45999',
    });
    assert.equal(outcome.ok, true, `${label}: ${JSON.stringify({ reason: outcome.reason, detail: outcome.detail })}`);
    assertNoAutoModeKeys(outcome.env, label);
  }
});

// ── the routed WORKER path ────────────────────────────────────────────
function claudeWorkerOpts(overrides = {}) {
  return {
    agent: 'claude',
    alias: 'oss-chat',
    model: MODEL,
    token: WORKER_TOKEN,
    proxyPort: 3459,
    briefPath: '/tmp/brief.md',
    cwd: '/tmp/proj',
    reportPath: '/tmp/report.md',
    ...overrides,
  };
}

test('a routed Claude worker on a chat-translate route carries the pair', () => {
  const launch = resolveWorkerLaunchParams(claudeWorkerOpts({ resolvedRoute: TRANSLATED_ROUTE }));
  assert.equal(launch.cmd, 'claude');
  assert.equal(launch.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:3459/r/oss-chat');
  assert.equal(launch.env[SERVER_KEY], '0');
  assert.equal(launch.env[MODEL_KEY], MODEL);
});

test('a passthrough route, the built-in alias and an unresolved route carry neither key', () => {
  for (const [label, opts] of [
    ['passthrough route', claudeWorkerOpts({ resolvedRoute: PASSTHROUGH_ROUTE })],
    ['built-in anthropic-oauth alias', claudeWorkerOpts({ alias: 'anthropic-oauth' })],
    ['no resolved route', claudeWorkerOpts()],
  ]) {
    const launch = resolveWorkerLaunchParams(opts);
    assert.equal(launch.cmd, 'claude', label);
    assertNoAutoModeKeys(launch.env, label);
  }
});

test('fail-closed: flag 0 and an invalid capability both leave the worker env as today', async () => {
  await withFlag('0', () => {
    const launch = resolveWorkerLaunchParams(claudeWorkerOpts({ resolvedRoute: TRANSLATED_ROUTE }));
    assertNoAutoModeKeys(launch.env, 'flag-off worker');
  });
  const quarantined = resolveWorkerLaunchParams(claudeWorkerOpts({ resolvedRoute: QUARANTINED_ROUTE }));
  assertNoAutoModeKeys(quarantined.env, 'quarantined-capability worker');
});

// ── the two CALLER wires (the `resolvedRoute` the call sites hand the worker launch) ──
// The object each call site passes as `resolvedRoute` is produced by the SAME resolver: both
// `01-read-worker.js:253` (`S._resolveRoute`) and `worker-continuation.js:598` (the injected
// `helpers.resolveRoute`, bound to `S._resolveRoute` at `delegate-worker/init/01.js:103`) call
// `createProxyRouteReadiness(...).resolveRoute`. So these two tests drive that REAL resolver with
// the real redacted provider-feed row shape and feed its answer through the launch exactly as the
// call sites do — the option object and its fields are the contract under test.
//
// The call sites' own options objects are NOT captured here: neither caller exposes a seam this
// file can spy on (`createWorkerSession` reads `S.resolveWorkerLaunchParams` only on the full
// create path; `createWorkerContinuation`'s `helpers` bag is injectable but reaching its launch
// needs the full resume fixture its own suites own). Asserting the wiring from source text would
// be a lint pin, not a test (AGENTS.md), so it stays a review item.
function routeDeps(providers) {
  return {
    getDataDir: () => os.tmpdir(),
    oauthProxyPort: () => 3459,
    findProjectConfig: () => ({ data: {} }),
    homedir: () => os.tmpdir(),
    listProviders: async () => providers,
    oauthProxySupervisor: {
      isRunning: () => true,
      start: () => ({ ok: true }),
      waitForHealth: async () => true,
      pushRoutesNow: async () => {},
      probeRoute: async () => ({ reachable: true }),
      mintWorkerToken: async () => WORKER_TOKEN,
      revokeToken: async () => {},
    },
    createSession: async () => ({ id: 'ac1a-caller-shape' }),
    getSession: () => null,
    dbModule: {},
  };
}

function providerRow(id, upstreamApis) {
  return { id, enabled: true, routable: true, upstream_apis: upstreamApis, base_url: 'https://upstream.invalid/v1' };
}

test('caller A (01-read-worker.js:351): the resolved route that call site passes makes the launch carry the pair', async () => {
  const delegateWorker = require('../lib/session-create/delegate-worker');
  delegateWorker.configure(routeDeps([providerRow('oss-chat', ['openai-chat'])]));
  // Exactly what :253 destructures for the launch opts the :351 call now forwards.
  const resolved = await delegateWorker._internals._resolveRoute({ route: 'oss-chat', model: MODEL, agent: 'claude' });
  assert.equal(resolved.alias, 'oss-chat');
  assert.deepEqual(resolved.upstreamApis, ['openai-chat']);

  const launch = resolveWorkerLaunchParams(claudeWorkerOpts({ alias: resolved.alias, resolvedRoute: resolved }));
  assert.equal(launch.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:3459/r/oss-chat');
  assert.equal(launch.env[SERVER_KEY], '0');
  assert.equal(launch.env[MODEL_KEY], MODEL);
});

test('caller B (worker-continuation.js:733): the same resolved route, and a passthrough one, decide the pair', async () => {
  const delegateWorker = require('../lib/session-create/delegate-worker');
  // The continuation's `resolved` (its :598 `helpers.resolveRoute(...)`) is this same answer.
  delegateWorker.configure(routeDeps([
    providerRow('oss-chat', ['openai-chat']),
    providerRow('anthropic-face', ['anthropic-messages']),
  ]));

  const translated = await delegateWorker._internals._resolveRoute({ route: 'oss-chat', model: MODEL, agent: 'claude' });
  const resumed = resolveWorkerLaunchParams(claudeWorkerOpts({ alias: translated.alias, resolvedRoute: translated }));
  assert.equal(resumed.env[SERVER_KEY], '0');
  assert.equal(resumed.env[MODEL_KEY], MODEL);

  const passthrough = await delegateWorker._internals._resolveRoute({ route: 'anthropic-face', model: MODEL, agent: 'claude' });
  const resumedPlain = resolveWorkerLaunchParams(claudeWorkerOpts({ alias: passthrough.alias, resolvedRoute: passthrough }));
  assertNoAutoModeKeys(resumedPlain.env, 'continuation on a passthrough route');
});

// ── the plain (unrouted) launch ─────────────────────────────────────────────
test('a plain create launch never carries the pair', () => {
  const savedTitleLookup = dbModule.getSessionTitleNew;
  dbModule.getSessionTitleNew = () => null;
  try {
    const result = resolveCreateLaunchParams({
      msg: { title: '', label: '', cmd: 'claude', args: [], cwd: '/tmp/proj' },
      ws: null,
      id: '5e55efc0-5e55-4359-83af-25bacb2127fb',
      preparedLaunchPlan: {},
      serverConfig: { SHELL: '/bin/zsh', HOME: '/Users/x' },
      cwd: '/tmp/proj',
      PORT: 3456,
      codexResumeCwdGuardEnabled: false,
      nativeAgentModelArgsEnabled: false,
      nativeModelArgsTraceEnabled: false,
      codexSandboxFlagEnabled: false,
      approvalHookSandboxFlagEnabled: false,
      wsSend: () => {},
      detachOwnerMutation: () => {},
      recordCodexResumeCwdMismatch: () => {},
      withCodexResumeCd: (args) => args,
      isResumeLaunchFn: () => false,
      prependMemdaBinToSessionPath: () => {},
      executionLocalityEnv: () => ({}),
      recordSessionDiagnostic: () => {},
    });
    assert.equal(result.cmd, 'claude');
    assertNoAutoModeKeys(result.env, 'plain create launch');
  } finally {
    dbModule.getSessionTitleNew = savedTitleLookup;
  }
});
