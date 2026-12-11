'use strict';

// @test-inputs: ../lib/session-create/claude-native-model-gate.js ../lib/session-create/provider-process.js ../lib/session-create/provider-process/parts/01-read-codex.js ../lib/session-create/lead-route-launch.js

// Integration tier — the LAUNCH contract of lib/session-create/claude-native-model-gate.js, through
// the REAL `prepareProviderSession`. The unit tier (tests/claude-native-model-gate.test.js) pins the pure
// decision; this file pins the SEAM: the durable record's model decides whether a Claude LEAD relaunch
// runs natively or rides its recovered route, and what reaches the spawn boundary either way.
//
//   A route-only `model_id` with NO `session_lead_route` row and a `routed` subagent-pick row
//        re-applies that pick's route: the row is written from the pick, the spawn carries
//        `ANTHROPIC_BASE_URL` (CTM's model proxy) and `--model <wireModel>`;
//   A natively servable `model_id` keeps its native launch: no route row written, no route env;
//   A route-only `model_id` with no recoverable pick route spawns NOTHING and resume-blocks with the
//        typed code `claude_model_unservable`.
//
// Never a real CLI and never a network: the PTY seam is `_spawnSessionPty` (it records the spawn and
// returns a stub process) and the proxy supervisor / route readiness are stubbed on their own modules —
// the same shape tests/native-agent-model-args.test/init/03.js uses for the routed-lead contract.

const assert = require('node:assert/strict');
const test = require('node:test');

const providerProcess = require('../lib/session-create/provider-process');
const { setLeadRouteReadiness } = require('../lib/session-create/proxy-route-readiness');
const supervisorMod = require('../lib/oauth-proxy-supervisor');
const pickTable = require('../lib/session-create/subagent-pick-table');

// Invented fixtures only: the session id is obviously synthetic (the export's uuid-shaped-module
// classify: low-entropy), like every other id in this file's own fixtures.
const SESSION_ID = '00000000-0000-4000-8000-000000000002';
const ROUTE_ID = 'route-fixture-multi-modal';
const WIRE_MODEL = 'fixture-v9-flash';
const NATIVE_MODEL = 'claude-opus-9-9';
const FACTS_REVISION = 'a'.repeat(64);
const PROFILE_FINGERPRINT = 'f'.repeat(64);

const _saved = {
  isRunning: supervisorMod.isRunning, start: supervisorMod.start,
  registerLeadToken: supervisorMod.registerLeadToken, revokeLeadToken: supervisorMod.revokeLeadToken,
};
test.after(() => {
  supervisorMod.isRunning = _saved.isRunning; supervisorMod.start = _saved.start;
  supervisorMod.registerLeadToken = _saved.registerLeadToken; supervisorMod.revokeLeadToken = _saved.revokeLeadToken;
  setLeadRouteReadiness(null);
});

/**
 * Drive the real `prepareProviderSession` for one Claude LEAD relaunch over injected deps, with the
 * proxy supervisor and the route readiness stubbed (no proxy, no network). `routeRows`/`picks` are the
 * two durable surfaces the seam reads.
 */
async function launchClaudeLead({ modelId, routeRow = null, pick = null } = {}) {
  const spawns = [];
  const diagnostics = [];
  const blocks = [];
  const routeWrites = [];
  const rows = { [SESSION_ID]: routeRow };

  pickTable._internals.reset();
  pickTable.configure({ supervisor: null, readiness: null, resolveSubagentPick: null, listLiveLeadSessions: () => [] });
  supervisorMod.isRunning = () => true;
  supervisorMod.start = () => ({ ok: true });
  supervisorMod.registerLeadToken = async () => ({ ok: true, token: 'ctml_' + 'a'.repeat(32) });
  supervisorMod.revokeLeadToken = async () => ({ ok: true });
  setLeadRouteReadiness({
    resolveRoute: async ({ route, model, agent }) => ({
      alias: route, model, agent, baseUrl: 'http://upstream.invalid', upstreamApis: ['anthropic-messages'],
      deployment: {
        version: 1, providerId: route, routeId: route, wireModelId: model, identityId: model,
        factsRevision: FACTS_REVISION, protocol: 'anthropic-messages', contextTokens: 1000000,
        inputTokens: null, maxOutputTokens: 65536, limitsSource: 'vendor', sourceKey: 'fixture-vendor',
        observedAt: '2026-11-17T00:00:00.000Z', inputModalities: ['text'], toolCalling: null, reasoningLevels: [],
      },
    }),
    waitForProxyHealth: async () => true,
    pushRoutesIfNeeded: async () => {},
    probeUpstream: async () => {},
  });

  providerProcess.configure(() => ({
    sessionInputAuthority: { observeProvider: () => {} },
    CTM_CODEX_APPROVAL_PROXY_CANARY: false, CTM_CODEX_APPROVAL_PROXY_SHADOW: false, approvalAgent: null,
    beginCodexApprovalProxyPreparation: () => null, bindCodexApprovalProxyToPty: () => null,
    _perfTracker: { runSyncProbed: (_n, fn) => fn() },
    _useSessionHostProcessForPty: () => true, sessionHostManager: { isPooled: () => false },
    _spawnSessionPty: (spawn) => { spawns.push(spawn); return { pid: 4242, onData() {}, onExit() {}, kill() {} }; },
    _prepareRestoredScrollbackSeed: async () => null,
    _wsSend: () => {},
    // The rest of the create-path's injected surface: no-ops on every one, so the launch only ever
    // touches this file's own recording spawn seam.
    createPtyStartupReservation: () => ({}),
    createSessionWithStartupTaskWithRetry: () => Promise.resolve(true),
    _resumeAttemptTracker: { begin: () => ({ attempt: 1 }) },
    _resumeLifecycleCoordinator: { begin: () => {} },
    _resumeLoadingAgentEnabled: () => true, _resumeLoadingMaxMs: () => 600000, _resumeLoadingServerCore: () => true,
    _retireResumeGenerationLocalState: () => {}, _armResumeHardCeiling: () => {},
    _fireResumeFirstByteWatchdog: () => {}, _fireResumeLoadingSafetyTimeout: () => {},
    _isAgentWorktreePath: () => false, _providerIdFromCmd: () => 'claude', _reportWorkerIpc: () => {},
    _providerRunningHoldMsForSession: () => 0, _stateSyncCreateSubscriptionOptions: () => ({}),
    _resyncViewingForSession: () => {}, _stripAgentWorktreePath: (value) => value,
    _subscribeStateSyncClient: () => {}, _viewerArbitration: () => {}, _detachOwnerMutation: async () => {},
    _enforceLifecycleCap: () => Promise.resolve(), _prepareScrollbackForSession: () => {},
    broadcastSessionList: () => {}, _setSessionAttentionFields: () => {}, _sessionMcpProfileSetting: () => '',
    resolveResumeGeneration: (generation) => Number(generation) || 1,
    _attentionMarkerMs: (value, fallback) => (Number(value) > 0 ? Number(value) : fallback),
    path: require('node:path'), claudeProjectDirForCwd: (value) => value,
    encodeClaudeProjectEntry: (value) => value, encodeProjectEntry: (value) => value, execFileCb: () => {},
    headlessWorker: { postMessage: () => {} }, parseSessionStartMs: () => 0,
    restoreRuntime: { beginRestoreState: () => {} }, _markRestoreInterruptionWaiting: () => {},
    seedClaudeModel: null, statusHooks: { registerSession: () => {} }, telemetry: { track: () => {} },
    sessionEvents: { emit: () => {} }, CODEX_RESUME_CWD_GUARD_ENABLED: false,
    RESUME_FIRSTBYTE_MS: 60000, RESUME_LIFECYCLE_V2_ENABLED: true,
    recordSessionDiagnostic: (id, event, detail) => diagnostics.push({ id, event, detail }),
    markSessionResumeBlocked: (id, info) => blocks.push({ id, info }),
    normalizeAgentType: (value) => String(value || ''),
    detectAgentType: () => 'claude',
    sessionRegistry: new Map(), serverConfig: {}, getDataDir: () => '', getSession: () => null, handleCreate: () => {},
    crypto: require('node:crypto'),
    harnessModelProfileLoader: async ({ deployment }) => ({
      fingerprint: PROFILE_FINGERPRINT, factsRevision: deployment.factsRevision,
      catalogPath: null, artifactBytes: 0, effectiveContext: deployment.contextTokens,
      autoCompactThreshold: null, historyKinds: ['text'], nativeCompact: 'unsupported',
      evidenceReceipt: 'fixture-profile', contextEnv: {},
    }),
    resolveSubagentPick: async () => null,
    dbModule: {
      getSessionLeadEffort: () => null,
      getSessionLeadRoute: (id) => rows[id] || null,
      setSessionLeadRoute: (row) => { routeWrites.push(row); rows[row.ctmSessionId] = { route_id: row.routeId, model: row.model, context_window: row.contextWindow ?? null }; return rows[row.ctmSessionId]; },
      delegatePrefMirror: { getLaunch: (id) => (id === SESSION_ID ? pick : null) },
    },
  }));

  const out = await providerProcess.prepareProviderSession({
    id: SESSION_ID, cmd: 'claude', args: ['--resume', SESSION_ID], cwd: '/repo', createAgentType: 'claude',
    msg: { _isRestore: true }, preparedLaunchPlan: { generation: 1, cwdIsDirectory: false },
    cols: 80, rows: 24, env: {}, ws: null, isResumeLaunch: true, title: 't', label: 't',
    model_id: modelId, model_provider: 'anthropic', ptyStartupAttempt: {},
    restoreSeedSnapshot: null, restoreSeedPrepared: null,
  });
  return { out, spawn: spawns[0], spawns, diagnostics, blocks, routeWrites, rows };
}

function routedPickRow(overrides = {}) {
  return { ctm_session_id: SESSION_ID, agent: 'claude', kind: 'routed', model: WIRE_MODEL,
    source: 'default', origin: 'memda', reason: '', route_id: ROUTE_ID, ...overrides };
}

test('a route-only relaunch re-applies its routed pick\'s route — the spawn carries ANTHROPIC_BASE_URL and --model', async () => {
  const { spawn, spawns, diagnostics, blocks, routeWrites } = await launchClaudeLead({
    modelId: WIRE_MODEL, pick: routedPickRow(),
  });

  assert.deepEqual(routeWrites, [{ ctmSessionId: SESSION_ID, agent: 'claude', routeId: ROUTE_ID,
    model: WIRE_MODEL, display: WIRE_MODEL, contextWindow: null }], 'the pick\'s route is written before the spawn');
  assert.deepEqual(diagnostics.filter((row) => row.event === 'lead-route-recovered-from-pick').map((row) => row.detail),
    [{ route_id: ROUTE_ID, model: WIRE_MODEL }]);

  assert.equal(spawns.length, 1, 'the relaunch reaches the spawn boundary');
  assert.equal(spawn.env.ANTHROPIC_BASE_URL, `http://127.0.0.1:${supervisorMod.DEFAULT_PORT}/r/${ROUTE_ID}`,
    'the lead runs against CTM\'s model proxy, not api.anthropic.com');
  assert.equal(spawn.env.ANTHROPIC_AUTH_TOKEN, 'ctml_' + 'a'.repeat(32));
  assert.equal(spawn.env.ANTHROPIC_DEFAULT_OPUS_MODEL, WIRE_MODEL);
  assert.deepEqual(spawn.args.slice(-2), ['--model', WIRE_MODEL], 'the route\'s wire model is the argv model');
  assert.deepEqual(blocks, [], 'a recovered route is never a refusal');
});

test('a natively servable relaunch keeps its native launch — no route row, no route env', async () => {
  const { spawn, spawns, blocks, routeWrites } = await launchClaudeLead({
    modelId: NATIVE_MODEL, pick: routedPickRow(),
  });

  assert.equal(spawns.length, 1);
  assert.deepEqual(routeWrites, [], 'a native model writes no route row');
  assert.deepEqual(blocks, []);
  assert.equal(Object.hasOwn(spawn.env, 'ANTHROPIC_BASE_URL'), false, 'a native launch gets no route env');
  assert.equal(spawn.args.includes('--model'), false, 'and no model flag');
});

test('a proven routed lead whose route is unrecoverable is refused with the typed code and spawns nothing', async () => {
  const { out, spawns, blocks, diagnostics, routeWrites } = await launchClaudeLead({
    modelId: WIRE_MODEL, pick: routedPickRow({ route_id: '' }),
  });

  assert.equal(spawns.length, 0, 'no CLI is spawned onto a route-only model');
  assert.equal(out.handled, true);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].id, SESSION_ID);
  assert.equal(blocks[0].info.code, 'claude_model_unservable');
  assert.equal(blocks[0].info.model, WIRE_MODEL);
  assert.equal(blocks[0].info.deterministic, true);
  assert.match(blocks[0].info.message, new RegExp(SESSION_ID), 'the refusal names the session');
  assert.match(blocks[0].info.message, new RegExp(WIRE_MODEL), 'the refusal names the model');
  assert.deepEqual(diagnostics.filter((row) => row.event === 'claude-model-unservable').map((row) => row.detail),
    [{ model: WIRE_MODEL, reason: 'no_pick_route' }]);
  assert.deepEqual(routeWrites, []);
});

test('a native lead whose routed pick names a CHILD model is never hijacked onto the child\'s route', async () => {
  const { spawn, spawns, blocks, routeWrites } = await launchClaudeLead({
    modelId: WIRE_MODEL, pick: routedPickRow({ model: 'fixture-child-model' }),
  });

  assert.equal(spawns.length, 1, 'the launch still happens');
  assert.deepEqual(routeWrites, [], 'a child-model pick writes no lead route');
  assert.deepEqual(blocks, []);
  assert.equal(Object.hasOwn(spawn.env, 'ANTHROPIC_BASE_URL'), false, 'and the lead is not moved onto a route');
  assert.equal(spawn.args.includes('--model'), false);
});
