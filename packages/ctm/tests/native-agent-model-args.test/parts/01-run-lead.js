'use strict';
const S = require('../state');

// Every Claude LEAD spawn now carries
// `--add-dir <dataDir>/worker-reports` (lib/agent-bundle/spawn.js#leadReportsDir; flag
// CTM_LEAD_REPORTS_ADD_DIR, default ON). A delegated worker and a Codex launch never do. Resolved
// LAZILY on purpose -- the hermetic CTM_DATA_DIR is pinned in init/01.js's before(), which runs
// after this module is evaluated, so a module-level constant would capture the caller's real dir.
function leadReportsAddDir() {
  return ['--add-dir', require('node:path').resolve(require('../../../lib/data-dir').getDataDir(), 'worker-reports')];
}

// ---------------------------------------------------------------------------------------------
// A lead launch applies
// its persisted gateway route. Injected fakes only -- no real proxy, no network. Added here, not a
// new file (tests/ is at its file-count ceiling).
// ---------------------------------------------------------------------------------------------
  function runLeadRouteLaunch(msg, extras = {}) {
    const { storedRouteReadFailure = false, stateOverrides = {}, dependencyOverrides = {} } = extras;
    const providerProcess = require('../../../lib/session-create/provider-process');
    const { setLeadRouteReadiness } = require('../../../lib/session-create/proxy-route-readiness');
    const supervisorMod = require('../../../lib/oauth-proxy-supervisor');
    // Capture the spawn so a test can read the exact env/argv of a ROUTED lead + routed pick.
    const spawns = [];
    const registrations = [];
    const diagnostics = [];
    const pickTable = require('../../../lib/session-create/subagent-pick-table');
    pickTable._internals.reset();
    pickTable.configure({ supervisor: null, readiness: null, resolveSubagentPick: null, listLiveLeadSessions: () => [] });
    const saved = {
      isRunning: supervisorMod.isRunning, start: supervisorMod.start,
      registerLeadToken: supervisorMod.registerLeadToken, revokeLeadToken: supervisorMod.revokeLeadToken,
    };
    supervisorMod.isRunning = () => true;
    supervisorMod.start = () => ({ ok: true });
    supervisorMod.registerLeadToken = async (input) => {
      registrations.push(input);
      return { ok: true, token: 'ctml_' + 'a'.repeat(32) };
    };
    supervisorMod.revokeLeadToken = async () => ({ ok: true });
    setLeadRouteReadiness({
      resolveRoute: async ({ route, model, agent }) => ({ alias: route, model, agent, baseUrl: 'http://upstream.invalid', upstreamApis: ['anthropic-messages'], deployment: {
        version: 1, providerId: route, routeId: route, wireModelId: model, identityId: model,
        factsRevision: 'a'.repeat(64), protocol: 'anthropic-messages', contextTokens: 1000000,
        inputTokens: null, maxOutputTokens: 65536, limitsSource: 'vendor', sourceKey: 'test-vendor',
        observedAt: '2026-10-13T00:00:00.000Z', inputModalities: ['text'], toolCalling: null, reasoningLevels: [],
      } }),
      waitForProxyHealth: async () => true,
      pushRoutesIfNeeded: async () => {},
      probeUpstream: async () => {},
    });
    const spawnCalls = [];
    const deps = {
      sessionInputAuthority: { observeProvider: () => {} },
      CODEX_RESUME_CWD_GUARD_ENABLED: false, RESUME_FIRSTBYTE_MS: 60000, RESUME_LIFECYCLE_V2_ENABLED: true,
      CTM_CODEX_APPROVAL_PROXY_CANARY: false, CTM_CODEX_APPROVAL_PROXY_SHADOW: false, approvalAgent: null,
      beginCodexApprovalProxyPreparation: () => null, bindCodexApprovalProxyToPty: () => null,
      _armResumeHardCeiling: () => {}, _fireResumeFirstByteWatchdog: () => {}, _fireResumeLoadingSafetyTimeout: () => {},
      _isAgentWorktreePath: () => false, _perfTracker: { runSyncProbed: (_n, fn) => fn() }, _providerIdFromCmd: () => 'claude',
      harnessModelProfileLoader: async ({ deployment }) => ({ fingerprint: 'f'.repeat(64), factsRevision: deployment.factsRevision,
        catalogPath: null, artifactBytes: 0, effectiveContext: deployment.contextTokens, autoCompactThreshold: null,
        historyKinds: ['text'], nativeCompact: 'unsupported', evidenceReceipt: 'test-profile',
        contextEnv: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(deployment.contextTokens) } }),
      _reportWorkerIpc: () => {}, _resumeAttemptTracker: { begin: () => ({ attempt: 1 }) }, _resumeLifecycleCoordinator: { begin: () => {} },
      _resumeLoadingAgentEnabled: () => true, _resumeLoadingMaxMs: () => 600000, _resumeLoadingServerCore: () => true,
      _retireResumeGenerationLocalState: () => {}, _sessionMcpProfileSetting: () => '', _setSessionAttentionFields: () => {},
      _spawnSessionPty: (spawn) => { spawns.push(spawn); spawnCalls.push(spawn); return { pid: 4242, onData() {}, onExit() {}, kill() {} }; },
      _providerRunningHoldMsForSession: () => 0,
      _stateSyncCreateSubscriptionOptions: () => ({}), _resyncViewingForSession: () => {}, _stripAgentWorktreePath: (p) => p,
      _subscribeStateSyncClient: () => {}, _useSessionHostProcessForPty: () => true, _viewerArbitration: () => {},
      _detachOwnerMutation: async () => {}, _prepareScrollbackForSession: () => {},
      _wsSend: () => {}, broadcastSessionList: () => {}, createPtyStartupReservation: () => ({}), normalizeAgentType: (t) => t,
      resolveResumeGeneration: (g) => Number(g) || 1, _attentionMarkerMs: (v, fallback) => (Number(v) > 0 ? Number(v) : fallback),
      createSessionWithStartupTaskWithRetry: () => Promise.resolve(true), crypto: require('node:crypto'),
      detectAgentType: () => 'claude', encodeClaudeProjectEntry: (c) => c, encodeProjectEntry: (c) => c, execFileCb: () => {},
      headlessWorker: { postMessage: () => {} }, parseSessionStartMs: () => 0, path: require('node:path'),
      restoreRuntime: { beginRestoreState: () => {} }, _markRestoreInterruptionWaiting: () => {},
      seedClaudeModel: null, serverConfig: {}, sessionEvents: { emit: () => {} }, sessionHostManager: { isPooled: () => false },
      sessionRegistry: new Map(), statusHooks: { registerSession: () => {} }, telemetry: { track: () => {} },
      claudeProjectDirForCwd: (c) => c,
      getDataDir: () => '', getSession: () => null, handleCreate: () => {}, _prepareRestoredScrollbackSeed: async () => null,
      dbModule: {
        getSessionLeadEffort: () => null,
        getSessionLeadRoute: () => { if (storedRouteReadFailure) throw new Error('route store unavailable'); return null; },
      },
    };
    Object.assign(deps, dependencyOverrides);
    deps.recordSessionDiagnostic = (id, event, detail) => diagnostics.push({ id, event, detail });
    if (extras.resolveSubagentPick !== undefined) deps.resolveSubagentPick = extras.resolveSubagentPick;
    if (extras.prepareLeadWorkerProxy !== undefined) deps.prepareLeadWorkerProxy = extras.prepareLeadWorkerProxy;
    providerProcess.configure(() => deps);
    const createAgentType = extras.createAgentType || 'claude';
    const state = {
      id: 'tab-lr', cmd: createAgentType === 'codex' ? 'codex' : 'claude',
      args: extras.args ? [...extras.args] : ['--resume', 'x'], cwd: '/work', createAgentType,
      msg, preparedLaunchPlan: { generation: 1, ...(extras.preparedLaunchPlan || {}), cwdIsDirectory: false }, cols: 80, rows: 24, env: extras.env || {}, ws: null,
      isResumeLaunch: false, title: 't', label: 't', model_id: 'm', model_provider: 'p',
      ptyStartupAttempt: {}, restoreSeedSnapshot: null, restoreSeedPrepared: null,
      ...stateOverrides,
    };
    const restore = () => {
      supervisorMod.isRunning = saved.isRunning; supervisorMod.start = saved.start;
      supervisorMod.registerLeadToken = saved.registerLeadToken; supervisorMod.revokeLeadToken = saved.revokeLeadToken;
      setLeadRouteReadiness(null);
    };
    // Restore only once the async launch has actually settled -- a bare `finally` here would run
    // synchronously on return and yank the stubs out from under prepareProviderSession's awaits.
    return Promise.resolve(providerProcess.prepareProviderSession(state))
      .then((out) => Object.assign({}, out, { spawn: spawns[0], spawnCalls, diagnostics, registrations }))
      .finally(restore);
  }
exports.runLeadRouteLaunch = runLeadRouteLaunch;
exports.leadReportsAddDir = leadReportsAddDir;
