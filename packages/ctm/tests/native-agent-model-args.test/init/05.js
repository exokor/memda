'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



// ---------------------------------------------------------------------------------------------
// Claude/Codex LEAD launch reads the Memda delegate pick and applies a native/inherit pick to THIS
// spawn's env/argv only. The load-bearing rule: with NO pick the spawn env and argv are
// byte-identical to today. Injected fakes only -- no Memda, no network, no real proxy.
// ---------------------------------------------------------------------------------------------
S.describe('default-subagent-model', () => {
  const providerProcess = require('../../../lib/session-create/provider-process');
  // A Claude LEAD spawn carries `--add-dir <dataDir>/worker-reports`; the harness's CTM_DATA_DIR
  // is pinned in init/01.js's before(), so the pair is resolved lazily through the shared helper.
  const { leadReportsAddDir } = require('../parts/01-run-lead');
  const { _applySubagentPickToSpawn } = require('../../../lib/session-create/provider-process');

  const BASE_ENV = { FOO: '1', ANTHROPIC_API_KEY: 'sk-test' };

  // Seam: drives the REAL prepareProviderSession with injected deps and a stubbed _spawnSessionPty
  // that CAPTURES the { args, env } of THIS spawn. The subagent resolver is filled from the
  // parameter and OMITTED from deps when undefined (a harness with no resolver = today's behavior).
  //
  // `leadRoute` (an object, or null = explicitly native) is optional and, when supplied,
  // drives the SAME `msg._launchLeadRoute` seam the block above uses -- the readiness singleton and
  // supervisor module are stubbed so a Claude/Codex LEAD resolves a route with no proxy and no
  // network. When it is omitted (undefined) nothing route-related is wired, exactly as before.
  //
  // `delegatePrefMirror` is the launch-truth store (lib/storage/delegate-pref-mirror-store.js).
  // Omitted from deps when undefined -- a harness with no mirror writes no launch row, exactly as before.
  // Every provider launch now requires a DURABLE, positive launch-plan generation (the
  // Date.now() fallback is gone). The launch state below supplies the intended explicit 41; this
  // parameter only lets a caller override it for its own case.
  // The harness's PTY is produced by this ONE overridable factory. A test that needs
  // to drive exit events swaps the FACTORY (and restores it) instead of replacing `_spawnSessionPty`, which
  // would also replace the harness's own spawn capture and make `out.spawn` undefined.
  let spawnPtyFactory = () => ({ pid: 4242, onData() {}, onExit() {}, kill() {} });

  function runSubagentPickLaunch({ msg = {}, createAgentType = 'claude', args = ['--resume', 'x'], env = { ...BASE_ENV }, resolveSubagentPick, prepareLeadWorkerProxy, delegatePrefMirror, opencodeMemdaMcp, getDataDir = () => '', leadRoute, preparedLaunchPlan = {}, injectedSessionId = null, launchParams = null, depsOverrides = null } = {}) {
    const spawns = [];
    // Every diagnostic this launch records, in order (so the early refusal can be asserted).
    const diagnostics = [];
    // The pick table is a process-wide singleton the launch path writes through. Reset it per
    // launch so one case's entry can never leak into the next, and configure it with no supervisor
    // and no readiness so its own push is a pure no-op (nothing here may reach the real proxy).
    const pickTable = require('../../../lib/session-create/subagent-pick-table');
    pickTable._internals.reset();
    pickTable.configure({ supervisor: null, readiness: null, resolveSubagentPick: null, listLiveLeadSessions: () => [] });

    let restoreRoute = () => {};
    let launchMsg = msg;
    let leadRouteDeps = undefined;
    if (leadRoute !== undefined) {
      const { setLeadRouteReadiness } = require('../../../lib/session-create/proxy-route-readiness');
      const supervisorMod = require('../../../lib/oauth-proxy-supervisor');
      const saved = {
        isRunning: supervisorMod.isRunning, start: supervisorMod.start,
        registerLeadToken: supervisorMod.registerLeadToken, revokeLeadToken: supervisorMod.revokeLeadToken,
      };
      supervisorMod.isRunning = () => true;
      supervisorMod.start = () => ({ ok: true });
      supervisorMod.registerLeadToken = async () => ({ ok: true, token: 'ctml_' + 'a'.repeat(32) });
      supervisorMod.revokeLeadToken = async () => ({ ok: true });
      // The readiness stub answers for EVERY agent (codex included) so a routed pick resolves.
      const readiness = {
        resolveRoute: async ({ route, model, agent }) => ({ alias: route, model, agent, baseUrl: 'http://upstream.invalid',
          upstreamApis: [agent === 'codex' ? 'openai-responses' : 'anthropic-messages'],
          deployment: { version: 1, providerId: route, routeId: route, wireModelId: model, identityId: model,
            factsRevision: 'a'.repeat(64), protocol: agent === 'codex' ? 'openai-responses' : 'anthropic-messages', contextTokens: 1000000,
            inputTokens: null, maxOutputTokens: 65536, limitsSource: 'vendor', sourceKey: 'test-vendor',
            observedAt: '2026-10-13T00:00:00.000Z', inputModalities: ['text'], toolCalling: null, reasoningLevels: [] } }),
        waitForProxyHealth: async () => true,
        pushRoutesIfNeeded: async () => {},
        probeUpstream: async () => {},
      };
      setLeadRouteReadiness(readiness);
      leadRouteDeps = { supervisor: supervisorMod, readiness, store: {
        setSessionLeadToken: async () => true, deleteSessionLeadToken: async () => 1,
      } };
      restoreRoute = () => {
        supervisorMod.isRunning = saved.isRunning; supervisorMod.start = saved.start;
        supervisorMod.registerLeadToken = saved.registerLeadToken; supervisorMod.revokeLeadToken = saved.revokeLeadToken;
        setLeadRouteReadiness(null);
      };
      launchMsg = { ...msg, _launchLeadRoute: leadRoute };
    }

    const deps = {
      sessionInputAuthority: { observeProvider: () => {} },
      CODEX_RESUME_CWD_GUARD_ENABLED: false, RESUME_FIRSTBYTE_MS: 60000, RESUME_LIFECYCLE_V2_ENABLED: true,
      CTM_CODEX_APPROVAL_PROXY_CANARY: false, CTM_CODEX_APPROVAL_PROXY_SHADOW: false, approvalAgent: null,
      beginCodexApprovalProxyPreparation: () => null, bindCodexApprovalProxyToPty: () => null,
      _armResumeHardCeiling: () => {}, _fireResumeFirstByteWatchdog: () => {}, _fireResumeLoadingSafetyTimeout: () => {},
      _isAgentWorktreePath: () => false, _perfTracker: { runSyncProbed: (_n, fn) => fn() }, _providerIdFromCmd: () => createAgentType,
      harnessModelProfileLoader: async ({ deployment }) => ({ fingerprint: 'f'.repeat(64), factsRevision: deployment.factsRevision,
        catalogPath: null, artifactBytes: 0, effectiveContext: deployment.contextTokens, autoCompactThreshold: null,
        historyKinds: ['text'], nativeCompact: 'unsupported', evidenceReceipt: 'test-profile', contextEnv: {} }),
      _reportWorkerIpc: () => {}, _resumeAttemptTracker: { begin: () => ({ attempt: 1 }) }, _resumeLifecycleCoordinator: { begin: () => {} },
      _resumeLoadingAgentEnabled: () => true, _resumeLoadingMaxMs: () => 600000, _resumeLoadingServerCore: () => true,
      _retireResumeGenerationLocalState: () => {}, _sessionMcpProfileSetting: () => '', _setSessionAttentionFields: () => {},
      _spawnSessionPty: (spawn) => { spawns.push(spawn); return spawnPtyFactory(); },
      _providerRunningHoldMsForSession: () => 0,
      _stateSyncCreateSubscriptionOptions: () => ({}), _resyncViewingForSession: () => {}, _stripAgentWorktreePath: (p) => p,
      _subscribeStateSyncClient: () => {}, _useSessionHostProcessForPty: () => true, _viewerArbitration: () => {},
      _detachOwnerMutation: async () => {}, _prepareScrollbackForSession: () => {},
      _wsSend: () => {}, broadcastSessionList: () => {}, createPtyStartupReservation: () => ({}), normalizeAgentType: (t) => t,
      resolveResumeGeneration: (g) => Number(g) || 1, _attentionMarkerMs: (v, fallback) => (Number(v) > 0 ? Number(v) : fallback),
      createSessionWithStartupTaskWithRetry: () => Promise.resolve(true), crypto: require('node:crypto'),
      detectAgentType: () => createAgentType, encodeClaudeProjectEntry: (c) => c, encodeProjectEntry: (c) => c, execFileCb: () => {},
      headlessWorker: { postMessage: () => {} }, parseSessionStartMs: () => 0, path: require('node:path'),
      recordSessionDiagnostic: () => {}, restoreRuntime: { beginRestoreState: () => {} }, _markRestoreInterruptionWaiting: () => {},
      seedClaudeModel: null, serverConfig: {}, sessionEvents: { emit: () => {} }, sessionHostManager: { isPooled: () => false },
      sessionRegistry: new Map(), statusHooks: { registerSession: () => {} }, telemetry: { track: () => {} },
      claudeProjectDirForCwd: (c) => c,
      getDataDir, leadRouteDeps, getSession: () => null, handleCreate: () => {}, _prepareRestoredScrollbackSeed: async () => null,
      dbModule: { getSessionLeadEffort: () => null },
    };
    if (resolveSubagentPick !== undefined) deps.resolveSubagentPick = resolveSubagentPick;
    if (prepareLeadWorkerProxy !== undefined) deps.prepareLeadWorkerProxy = prepareLeadWorkerProxy;
    if (delegatePrefMirror !== undefined) deps.delegatePrefMirror = delegatePrefMirror;
    // The inline Memda MCP entry for an OpenCode LEAD. Omitted from deps when undefined --
    // a harness with no dep launches byte-identically to today.
    if (opencodeMemdaMcp !== undefined) deps.opencodeMemdaMcp = opencodeMemdaMcp;
    // Mechanism coverage: an ADDITIVE override hook, so a case can observe the REAL seam
    // implementations (spawn, reservation construction, the native generation fence) without the shared
    // fixture having to grow a bespoke parameter per assertion.
    if (depsOverrides) Object.assign(deps, depsOverrides);
    deps.recordSessionDiagnostic = (id, event, detail) => diagnostics.push({ id, event, detail });
    providerProcess.configure(() => deps);
    const state = {
      id: 'tab-sp', cmd: createAgentType === 'codex' ? 'codex' : createAgentType === 'opencode' ? 'opencode' : 'claude', args: [...args], cwd: '/work', createAgentType,
      msg: launchMsg, preparedLaunchPlan: { generation: 41, ...preparedLaunchPlan, cwdIsDirectory: false },
      _injectedSessionId: injectedSessionId, cols: 80, rows: 24, env: { ...env }, ws: null,
      // The launch-params
      // bag server.js forwards verbatim (`_launchParams`) -- the channel the minted OpenCode v2
      // session id rides. Omitted unless a case supplies it, so every other launch is unchanged.
      ...(launchParams ? { _launchParams: launchParams } : {}),
      isResumeLaunch: false, title: 't', label: 't', model_id: 'm', model_provider: 'p',
      ptyStartupAttempt: {}, restoreSeedSnapshot: null, restoreSeedPrepared: null,
    };
    // Restore only once the async launch has actually settled (a bare `finally` would run synchronously
    // on return and yank the route stubs out from under prepareProviderSession's awaits).
    return Promise.resolve(providerProcess.prepareProviderSession(state))
      .then((out) => ({ out, spawn: spawns[0], spawns, diagnostics }))
      .finally(restoreRoute);
  }

  // The captured spawn env minus the per-launch timestamp (which is never part of the identity).
  function spawnEnvOf(captured) {
    const env = { ...captured.spawn.env };
    delete env.CTM_MODEL_PROCESS_GENERATION;
    return env;
  }

  S.it('byte-identity gate: none/vendor, none/read_failed, unservable and routed picks change nothing', async () => {
    const stubs = [
      { label: 'vendor', pick: { kind: 'none', reason: 'vendor' } },
      { label: 'read_failed', pick: { kind: 'none', reason: 'read_failed', detail: 'x' } },
      { label: 'unservable', pick: { kind: 'unservable', agent: 'codex', reason: 'codex_inherit_unenforceable', source: 'session' } },
      { label: 'routed', pick: { kind: 'routed', agent: 'claude', model: 'glm', routeId: 'r1', alias: 'glm', effort: '', source: 'session', metadataRevision: 'a'.repeat(64) } },
    ];
    for (const agent of ['claude', 'codex']) {
      const baseArgs = agent === 'codex' ? ['-m', 'gpt-5.6-terra', 'resume', 'abc'] : ['--resume', 'x'];
      const base = await runSubagentPickLaunch({ createAgentType: agent, args: [...baseArgs] });
      for (const { label, pick } of stubs) {
        const out = await runSubagentPickLaunch({ createAgentType: agent, args: [...baseArgs], resolveSubagentPick: async () => pick });
        assert.deepEqual(spawnEnvOf(out), spawnEnvOf(base), agent + '/' + label + ': spawn env is byte-identical');
        assert.deepEqual(out.spawn.args, base.spawn.args, agent + '/' + label + ': spawn argv is byte-identical');
      }
    }
  });

  S.it('Claude native adds SUBAGENT_MODEL + FORCE and no argv; inherit adds only FORCE', async () => {
    const base = await runSubagentPickLaunch({ createAgentType: 'claude', args: ['--resume', 'x'] });
    const native = await runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--resume', 'x'],
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session' }),
    });
    assert.deepEqual(spawnEnvOf(native), {
      ...spawnEnvOf(base), CLAUDE_CODE_SUBAGENT_MODEL: 'haiku', CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1',
    });
    assert.deepEqual(native.spawn.args, base.spawn.args, 'claude native never touches argv');

    const inherit = await runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--resume', 'x'],
      resolveSubagentPick: async () => ({ kind: 'inherit', agent: 'claude', source: 'default' }),
    });
    assert.deepEqual(spawnEnvOf(inherit), { ...spawnEnvOf(base), CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' });
    assert.equal('CLAUDE_CODE_SUBAGENT_MODEL' in spawnEnvOf(inherit), false, 'inherit names no model');
  });

  S.it('Codex native prepends 12 -c role items, keeps the lead -m, and writes the role file', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-pick-'));
    try {
      const baseArgs = ['-m', 'gpt-5.6-terra', 'resume', 'abc'];
      const base = await runSubagentPickLaunch({ createAgentType: 'codex', args: [...baseArgs] });
      const native = await runSubagentPickLaunch({
        createAgentType: 'codex', args: [...baseArgs], getDataDir: () => dataDir,
        resolveSubagentPick: async () => ({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: '', source: 'session' }),
      });
      const args = native.spawn.args;
      // 12 leading `-c` items, then the unchanged baseline argv.
      assert.equal(args.length, 12 + baseArgs.length, '12 prepended -c items');
      assert.deepEqual(args.slice(12), baseArgs, 'the baseline argv is unchanged and follows the -c block');
      assert.equal(args.slice(0, 12).filter((a) => a === '-c').length, 6, '6 -c flags (3 roles x 2 settings)');
      // The lead's own -m survives, still adjacent.
      const mIndex = args.indexOf('-m');
      assert.ok(mIndex >= 12, '-m is present after the prepended block');
      assert.equal(args[mIndex + 1], 'gpt-5.6-terra', 'the lead -m value is untouched');
      // The role file exists at the planner's content-addressed path with the exact body.
      const hash16 = require('node:crypto').createHash('sha256').update('gpt-6-luna\n').digest('hex').slice(0, 16);
      const rolePath = path.join(dataDir, 'codex-subagent-roles', hash16 + '.toml');
      assert.equal(fs.readFileSync(rolePath, 'utf8'), 'model = "gpt-6-luna"\n');
      assert.deepEqual(spawnEnvOf(native), spawnEnvOf(base), 'codex native injects no env keys');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  S.it('a worker launch never calls the resolver and stays byte-identical', async () => {
    let calls = 0;
    const base = await runSubagentPickLaunch({ createAgentType: 'claude', args: ['--resume', 'x'], msg: { agentRole: 'worker' } });
    const worker = await runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--resume', 'x'], msg: { agentRole: 'worker' },
      resolveSubagentPick: async () => { calls += 1; return { kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session' }; },
    });
    assert.equal(calls, 0, 'the resolver is never called for a worker');
    assert.deepEqual(spawnEnvOf(worker), spawnEnvOf(base));
    assert.deepEqual(worker.spawn.args, base.spawn.args);
  });

  S.it('the session projects subagent_pick (kind/model/source/origin), the read_failed shape, or null', async () => {
    const native = await runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--resume', 'x'],
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session', origin: 'memda' }),
    });
    assert.deepEqual(native.out.providerState.session.subagent_pick, { kind: 'native', model: 'haiku', effort: null, source: 'session', origin: 'memda' },
      'the Claude native path applies no effort, so the launch claims none');

    // A pick served from the persisted mirror says so, so the picker can flag its staleness.
    const fromMirror = await runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--resume', 'x'],
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'default', origin: 'mirror', mirroredAt: 'then' }),
    });
    assert.deepEqual(fromMirror.out.providerState.session.subagent_pick, { kind: 'native', model: 'haiku', effort: null, source: 'default', origin: 'mirror' });

    const none = await runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--resume', 'x'],
      resolveSubagentPick: async () => ({ kind: 'none', reason: 'vendor' }),
    });
    assert.equal(none.out.providerState.session.subagent_pick, null);

    // A pick LOST to a failed Memda read is NOT the same as "no pick stored" -- the picker says
    // Memda did not answer instead of showing a bare null.
    const readFailed = await runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--resume', 'x'],
      resolveSubagentPick: async () => ({ kind: 'none', reason: 'read_failed', detail: 'timeout' }),
    });
    assert.deepEqual(readFailed.out.providerState.session.subagent_pick, { kind: 'none', reason: 'read_failed' });
  });

  // -------------------------------------------------------------------------------------------
  // The launch persists ONE launch-truth row for EVERY resolved kind --
  // a `none` included, so an adopted no-pick lead is distinguishable from a lead with no row at al
  // The write goes through the deps getter (like resolveSubagentPick): a harness with no
  // mirror writes nothing and its spawn is unchanged, and a store that throws never fails a launch.
  // -------------------------------------------------------------------------------------------
  S.it('launch truth: every resolved kind writes exactly one setLaunch row and the spawn is unchanged', async () => {
    const cases = [
      { label: 'none/vendor', pick: { kind: 'none', reason: 'vendor' },
        row: { kind: 'none', model: '', source: '', origin: '', reason: 'vendor', routeId: '', effort: null } },
      { label: 'native/memda', pick: { kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session', origin: 'memda' },
        row: { kind: 'native', model: 'haiku', source: 'session', origin: 'memda', reason: '', routeId: '', effort: null } },
      { label: 'native/mirror', pick: { kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'default', origin: 'mirror' },
        row: { kind: 'native', model: 'haiku', source: 'default', origin: 'mirror', reason: '', routeId: '', effort: null } },
      { label: 'routed', pick: { kind: 'routed', agent: 'claude', model: 'glm', routeId: 'r1', alias: 'glm', effort: '', source: 'session', origin: 'memda' },
        row: { kind: 'routed', model: 'glm', source: 'session', origin: 'memda', reason: '', routeId: 'r1', effort: null } },
      { label: 'unservable', pick: { kind: 'unservable', agent: 'codex', reason: 'codex_inherit_unenforceable', source: 'session', origin: 'memda' },
        row: { kind: 'unservable', model: '', source: 'session', origin: 'memda', reason: 'codex_inherit_unenforceable', routeId: '', effort: null } },
      { label: 'none/read_failed', pick: { kind: 'none', reason: 'read_failed', detail: 'timeout' },
        row: { kind: 'none', model: '', source: '', origin: '', reason: 'read_failed', routeId: '', effort: null } },
    ];
    for (const { label, pick, row } of cases) {
      const writes = [];
      const leadRoute = label === 'routed' ? { routeId: 'lead-route', model: 'lead-model', contextWindow: 1000000 } : undefined;
      const out = await runSubagentPickLaunch({
        createAgentType: 'claude', args: ['--resume', 'x'],
        leadRoute,
        resolveSubagentPick: async () => pick,
        delegatePrefMirror: { setLaunch: (arg) => { writes.push(arg); } },
      });
      assert.equal(writes.length, 1, label + ': exactly one launch-truth row');
      assert.deepEqual(writes[0], { ctmSessionId: 'tab-sp', agent: 'claude', ...row, nativeSubagents: '',
        processGeneration: 41, harness: 'claude-code', providerThreadId: 'x' }, label + ': the row is the applied pick with its captured owner');
      // The write is bookkeeping -- it must not perturb this spawn at all. The comparison runs
      // the SAME pick with NO mirror dep, so the only difference under test is the presence of the write.
      const base = await runSubagentPickLaunch({
        createAgentType: 'claude', args: ['--resume', 'x'], leadRoute, resolveSubagentPick: async () => pick,
      });
      assert.deepEqual(spawnEnvOf(out), spawnEnvOf(base), label + ': spawn env is byte-identical with a mirror present');
      assert.deepEqual(out.spawn.args, base.spawn.args, label + ': spawn argv is byte-identical with a mirror present');
    }
  });

  S.it('launch truth: no mirror dep writes nothing, and a rejected setLaunch never fails the launch', async () => {
    // The older shape: no dep at all -> a live launch, and nothing written anywhere.
    const noDep = await runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--resume', 'x'],
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session' }),
    });
    assert.ok(noDep.spawn, 'the launch still happened with no mirror dep');

    // A throwing store is REPORTed and swallowed: launch truth is bookkeeping, never a launch failure.
    const stderrChunks = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => { stderrChunks.push(String(chunk)); return true; };
    try {
      const out = await runSubagentPickLaunch({
        createAgentType: 'claude', args: ['--resume', 'x'],
        resolveSubagentPick: async () => ({ kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session' }),
        delegatePrefMirror: { setLaunch: () => Promise.reject(new Error('db down')) },
      });
      assert.ok(out.spawn, 'a failed launch-truth write never fails the launch');
      assert.deepEqual(out.spawn.args, [...leadReportsAddDir(), '--resume', 'x'], 'the spawn argv is unaffected by the write failure');
      assert.ok(stderrChunks.some((line) => line.includes('[subagent-pick] setLaunch failed session=tab-sp')), 'the failure is REPORTed on stderr');
    } finally {
      process.stderr.write = originalWrite;
    }
  });

  S.it('routed proxy preparation failure persists an explicit unapplied result', async () => {
    const writes = [];
    const out = await runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--resume', 'x'], leadRoute: null,
      resolveSubagentPick: async () => ({ kind: 'routed', agent: 'claude', model: 'glm', routeId: 'r1', alias: 'glm',
        effort: '', source: 'session', origin: 'memda', metadataRevision: 'a'.repeat(64) }),
      prepareLeadWorkerProxy: async () => ({ ok: false, reason: 'proxy_unhealthy' }),
      delegatePrefMirror: { setLaunch: (input) => { writes.push(input); } },
    });
    assert.ok(out.spawn, 'proxy preparation refusal does not block the lead launch');
    assert.deepEqual(out.out.providerState.session.subagent_pick, { kind: 'none', reason: 'launch_apply_failed' });
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0], { ctmSessionId: 'tab-sp', agent: 'claude', kind: 'none', model: '',
      source: '', origin: '', reason: 'launch_apply_failed', routeId: '', processGeneration: 41,
      harness: 'claude-code', providerThreadId: 'x', effort: null, nativeSubagents: '' },
      'a pick that was never applied claims no effort');
  });

  S.it('threadless native Codex launch truth persists a nullable thread without scoped routed authority', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-pick-threadless-'));
    try {
      const writes = [];
      const out = await runSubagentPickLaunch({
        createAgentType: 'codex', args: ['-m', 'gpt-5.6-terra'], getDataDir: () => dataDir,
        resolveSubagentPick: async () => ({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: '', source: 'default', origin: 'memda' }),
        delegatePrefMirror: { setLaunch: (input) => { writes.push(input); } },
      });
      assert.ok(out.spawn);
      assert.equal(out.out.providerState.session._modelExecutionRecipe.providerThreadId, null);
      assert.deepEqual(out.out.providerState.session.subagent_pick,
        { kind: 'native', model: 'gpt-6-luna', effort: '', source: 'default', origin: 'memda' },
        "a Codex native pick that names no effort is the KNOWN 'no role effort override' state, not unknown");
      assert.deepEqual(writes, [{ ctmSessionId: 'tab-sp', agent: 'codex', kind: 'native', model: 'gpt-6-luna',
        source: 'default', origin: 'memda', reason: '', routeId: '', processGeneration: 41,
        harness: 'codex-cli', providerThreadId: null, effort: '', nativeSubagents: '' }],
        "a Codex native pick with no effort persists the KNOWN 'no role effort override' (not unknown)");
      assert.equal(require('../../../lib/session-create/subagent-pick-table')._internals.entries.size, 0,
        'a threadless native launch records no routed capability');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  S.it('Codex role-file preparation failure records no successfully applied native model', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-pick-role-failure-'));
    const blockedDataDir = path.join(tempDir, 'not-a-directory');
    fs.writeFileSync(blockedDataDir, 'occupied');
    try {
      const writes = [];
      const out = await runSubagentPickLaunch({
        createAgentType: 'codex', args: ['resume', 'thread-role-failure'], getDataDir: () => blockedDataDir,
        resolveSubagentPick: async () => ({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: '', source: 'session', origin: 'memda' }),
        delegatePrefMirror: { setLaunch: (input) => { writes.push(input); } },
      });
      assert.ok(out.spawn, 'role-file preparation failure does not block the lead launch');
      assert.deepEqual(out.out.providerState.session.subagent_pick, { kind: 'none', reason: 'launch_apply_failed' });
      assert.deepEqual(writes, [{ ctmSessionId: 'tab-sp', agent: 'codex', kind: 'none', model: '', source: '',
        origin: '', reason: 'launch_apply_failed', routeId: '', processGeneration: 41, harness: 'codex-cli',
        providerThreadId: 'thread-role-failure', effort: null, nativeSubagents: '' }],
        'a role-file write failure applies no effort and claims none');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------------------------
  // The
  // persisted launch row carries the effort the spawn ACTUALLY applied -- only a native Codex role
  // plan applies one. The Claude native path is an env injection and a routed pick's effort belongs
  // to the worker recipe, so neither may claim an effort here.
  // -------------------------------------------------------------------------------------------
  S.it('a native Codex launch persists and projects the effort it applied', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-pick-effort-'));
    try {
      const writes = [];
      const out = await runSubagentPickLaunch({
        createAgentType: 'codex', args: ['-m', 'gpt-5.6-terra', 'resume', 'abc'], getDataDir: () => dataDir,
        resolveSubagentPick: async () => ({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'high', source: 'session', origin: 'memda' }),
        delegatePrefMirror: { setLaunch: (input) => { writes.push(input); } },
      });
      assert.equal(writes.length, 1);
      assert.equal(writes[0].effort, 'high', 'the applied effort reaches the launch row');
      assert.deepEqual(out.out.providerState.session.subagent_pick,
        { kind: 'native', model: 'gpt-6-luna', effort: 'high', source: 'session', origin: 'memda' });
      // The role file is WHERE it was applied, so the claim is checkable against the real artifact.
      const hash16 = require('node:crypto').createHash('sha256').update('gpt-6-luna\nhigh').digest('hex').slice(0, 16);
      assert.equal(fs.readFileSync(path.join(dataDir, 'codex-subagent-roles', hash16 + '.toml'), 'utf8'),
        'model = "gpt-6-luna"\nmodel_reasoning_effort = "high"\n');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  S.it('a Claude native launch persists and projects NULL effort even when the pick names one', async () => {
    const writes = [];
    const out = await runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--resume', 'x'],
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'claude', model: 'haiku', effort: 'high', source: 'session', origin: 'memda' }),
      delegatePrefMirror: { setLaunch: (input) => { writes.push(input); } },
    });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].effort, null, 'the Claude native env path applies a model only, so no effort is claimed');
    assert.deepEqual(out.out.providerState.session.subagent_pick,
      { kind: 'native', model: 'haiku', effort: null, source: 'session', origin: 'memda' });
    // The applied env is still exactly the model + force pair: nothing quietly carried the effort.
    assert.equal(spawnEnvOf(out).CLAUDE_CODE_SUBAGENT_MODEL, 'haiku');
    assert.equal(spawnEnvOf(out).CLAUDE_CODE_SUBAGENT_MODEL_FORCE, '1');
  });

  S.it('a routed Codex launch persists the effort of the SAME native-child role file it installs', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-pick-effort-routed-'));
    try {
      const writes = [];
      const LEAD = { routeId: 'r1', model: 'deepseek-v4p1-flash', contextWindow: 1000000 };
      const out = await runSubagentPickLaunch({
        createAgentType: 'codex', args: ['-m', 'gpt-5.6-terra', 'resume', 'abc'], getDataDir: () => dataDir, leadRoute: LEAD,
        resolveSubagentPick: async () => ({ kind: 'routed', agent: 'codex', model: 'gpt-6-luna', routeId: 'r1', alias: 'r1',
          effort: 'high', source: 'session', metadataRevision: 'a'.repeat(64) }),
        delegatePrefMirror: { setLaunch: (input) => { writes.push(input); } },
      });
      assert.equal(writes.length, 1);
      assert.equal(writes[0].kind, 'routed');
      // A routed Codex child is the lead's NATIVE child whose request the proxy re-targets; the role
      // file is the same kind of artifact a native pick installs, so its effort is launch truth too.
      assert.equal(writes[0].effort, 'high', 'the routed native-child role effort reaches the launch row');
      assert.equal(out.out.providerState.session.subagent_pick.effort, 'high');
      // The role file names the worker alias (the proxy re-targets the model) and the same effort.
      const hash16 = require('node:crypto').createHash('sha256').update(S.WORKER_MODEL_ALIAS + '\nhigh').digest('hex').slice(0, 16);
      assert.equal(fs.readFileSync(path.join(dataDir, 'codex-subagent-roles', hash16 + '.toml'), 'utf8'),
        'model = ' + JSON.stringify(S.WORKER_MODEL_ALIAS) + '\nmodel_reasoning_effort = "high"\n');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  S.it('a Claude routed pick is env-only: no role file, so no native-role effort is claimed', async () => {
    const writes = [];
    const out = await runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--resume', 'x'], leadRoute: null,
      resolveSubagentPick: async () => ({ kind: 'routed', agent: 'claude', model: 'glm', routeId: 'r1', alias: 'glm',
        effort: 'high', source: 'session', metadataRevision: 'a'.repeat(64) }),
      prepareLeadWorkerProxy: async () => ({ ok: true, token: 'ctml_test',
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/r/anthropic-oauth', ANTHROPIC_AUTH_TOKEN: 'ctml_test' } }),
      delegatePrefMirror: { setLaunch: (input) => { writes.push(input); } },
    });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].kind, 'routed');
    assert.equal(writes[0].effort, null, 'the Claude routed path injects env only and installs no role file');
    assert.equal(out.out.providerState.session.subagent_pick.effort, null);
  });

  S.it('a native Codex launch whose role plan failed to install persists NULL effort', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-pick-effort-failure-'));
    const blockedDataDir = path.join(tempDir, 'not-a-directory');
    fs.writeFileSync(blockedDataDir, 'occupied');
    try {
      const writes = [];
      const out = await runSubagentPickLaunch({
        createAgentType: 'codex', args: ['resume', 'thread-effort-failure'], getDataDir: () => blockedDataDir,
        resolveSubagentPick: async () => ({ kind: 'native', agent: 'codex', model: 'gpt-6-luna', effort: 'high', source: 'session', origin: 'memda' }),
        delegatePrefMirror: { setLaunch: (input) => { writes.push(input); } },
      });
      assert.ok(out.spawn, 'a failed role-file write never blocks the launch');
      assert.equal(writes.length, 1);
      assert.equal(writes[0].kind, 'none');
      assert.equal(writes[0].effort, null, 'an unapplied pick claims no effort');
      assert.deepEqual(out.out.providerState.session.subagent_pick, { kind: 'none', reason: 'launch_apply_failed' });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  S.it('_applySubagentPickToSpawn never mutates its inputs', () => {
    const launchArgs = ['-m', 'gpt-5.6-terra', 'resume', 'abc'];
    const spawnEnv = { FOO: '1', ANTHROPIC_API_KEY: 'sk-test' };
    const plan = { env: { CLAUDE_CODE_SUBAGENT_MODEL: 'haiku' }, deleteEnv: ['ANTHROPIC_API_KEY'], codexArgs: ['-c', 'x=1'] };
    const out = _applySubagentPickToSpawn({ launchArgs, spawnEnv, plan });
    assert.deepEqual(launchArgs, ['-m', 'gpt-5.6-terra', 'resume', 'abc'], 'input argv untouched');
    assert.deepEqual(spawnEnv, { FOO: '1', ANTHROPIC_API_KEY: 'sk-test' }, 'input env untouched');
    assert.deepEqual(out.launchArgs, ['-c', 'x=1', '-m', 'gpt-5.6-terra', 'resume', 'abc']);
    assert.deepEqual(out.spawnEnv, { FOO: '1', CLAUDE_CODE_SUBAGENT_MODEL: 'haiku' });
    // A null plan is a pass-through of the same objects.
    const same = _applySubagentPickToSpawn({ launchArgs, spawnEnv, plan: null });
    assert.equal(same.launchArgs, launchArgs);
    assert.equal(same.spawnEnv, spawnEnv);
  });

  // -------------------------------------------------------------------------------------------
  // A ROUTED pick on a
  // native Claude lead. The lead has to be put ON the proxy for its subagents, so the launch calls
  // prepareLeadWorkerProxy — but the CARRIER it registers is the native mTLS one, whose four
  // transport values (base URL, client cert, client key, CA) are written into the private generated
  // `--settings` payload. It therefore injects NO env at all: the caller's own auth survives
  // untouched, and the lead's model/argv stay byte-identical (no ANTHROPIC_DEFAULT_*, no --model).
  // A routed lead already reaches the proxy, so only the subagent model changes.
  // `prepareLeadWorkerProxy` is injected through the same deps getter the cases above use, so no
  // proxy is ever touched.
  // -------------------------------------------------------------------------------------------
  const ROUTED_PICK = { kind: 'routed', agent: 'claude', model: 'deepseek-x', routeId: 'r1', alias: 'r1', effort: '', source: 'session', metadataRevision: 'a'.repeat(64) };
  const FAKE_TOKEN = 'ctml_test';
  const FAKE_ENV = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/r/anthropic-oauth', ANTHROPIC_AUTH_TOKEN: FAKE_TOKEN };

  S.it('native Claude lead + routed pick adds ONLY the child routing env and never touches argv', async () => {
    const nativeArgs = ['--session-id', 'native-provider-thread-93'];
    const base = await runSubagentPickLaunch({ createAgentType: 'claude', args: nativeArgs,
      preparedLaunchPlan: { generation: 93 }, injectedSessionId: 'native-provider-thread-93' });
    let proxyCalls = 0;
    const nativeProxyCalls = [];
    const routed = await runSubagentPickLaunch({
      createAgentType: 'claude', args: nativeArgs,
      preparedLaunchPlan: { generation: 93 }, injectedSessionId: 'native-provider-thread-93',
      resolveSubagentPick: async () => ROUTED_PICK,
      // The real launcher returns an EMPTY env on this path (the transport lives in the private
      // generated settings payload), so the fixture mirrors that exactly.
      prepareLeadWorkerProxy: async (input) => { proxyCalls += 1; nativeProxyCalls.push(input); return { ok: true, token: FAKE_TOKEN, env: {} }; },
    });

    assert.equal(proxyCalls, 1, 'a native Claude lead with a routed pick registers on the proxy');
    const call = nativeProxyCalls[0];
    // Native authorization is bound to the planned PTY lifetime and the exact physical Claude thread...
    assert.deepEqual([call.sessionId, call.plannedGeneration, call.processGeneration, call.providerThreadId, call.signal],
      ['tab-sp', 93, 93, 'native-provider-thread-93', null]);
    // ...and the PRIVATE carrier is prepared against THIS launch's original argv/cwd/env, including the
    // caller's own auth key, which must reach the preparation untouched.
    assert.deepEqual(call.args, nativeArgs);
    assert.equal(call.cwd, '/work');
    assert.equal(call.env.ANTHROPIC_API_KEY, BASE_ENV.ANTHROPIC_API_KEY);
    assert.equal('isCurrentGeneration' in call, false, 'no coordinator fence dep in this harness => unchanged semantics');
    assert.equal(routed.out.providerState.session._modelExecutionRecipe.providerThreadId,
      call.providerThreadId, 'the persisted host recipe names the same thread as native token ownership');
    // The mTLS carrier injects nothing process-wide, so the caller's native
    // API key is preserved — nothing launcher-owned replaces it, and the certificate is the identity.
    const baseEnv = spawnEnvOf(base);
    assert.equal('ANTHROPIC_API_KEY' in baseEnv, true, 'the baseline really does carry a native key');
    delete baseEnv.ANTHROPIC_API_KEY;
    assert.deepEqual(spawnEnvOf(routed), {
      ...baseEnv,
      ANTHROPIC_API_KEY: BASE_ENV.ANTHROPIC_API_KEY,
      CLAUDE_CODE_SUBAGENT_MODEL: S.WORKER_MODEL_ALIAS,
      CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1',
    });
    assert.equal(spawnEnvOf(routed).ANTHROPIC_API_KEY, BASE_ENV.ANTHROPIC_API_KEY,
      "caller auth survives: no launcher-owned credential replaces it");
    assert.equal('ANTHROPIC_AUTH_TOKEN' in spawnEnvOf(routed), false, 'no bearer token is injected');
    assert.notEqual(spawnEnvOf(routed).ANTHROPIC_BASE_URL, FAKE_ENV.ANTHROPIC_BASE_URL,
      'the routed-proxy base URL is not the native carrier any more');
    // The lead's own model is byte-identical: no ANTHROPIC_DEFAULT_*_MODEL, no --model.
    for (const key of ['ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS']) {
      assert.equal(key in spawnEnvOf(routed), false, key + ' must not be set on a native lead');
    }
    assert.deepEqual(routed.spawn.args, base.spawn.args, 'the native lead argv is byte-identical');
  });

  S.it('a failed prepareLeadWorkerProxy injects nothing and records subagent-pick-proxy-unavailable', async () => {
    const base = await runSubagentPickLaunch({ createAgentType: 'claude', args: ['--resume', 'x'] });
    const failed = await runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--resume', 'x'],
      resolveSubagentPick: async () => ROUTED_PICK,
      prepareLeadWorkerProxy: async () => ({ ok: false, reason: 'proxy_unhealthy' }),
    });

    assert.deepEqual(spawnEnvOf(failed), spawnEnvOf(base), 'a failed proxy registration is zero injection');
    assert.deepEqual(failed.spawn.args, base.spawn.args, 'argv is untouched');
    const ev = failed.diagnostics.find((d) => d.event === 'subagent-pick-proxy-unavailable');
    assert.ok(ev, 'the refusal is diagnosable');
    assert.equal(ev.detail.reason, 'proxy_unhealthy');
    assert.equal(failed.diagnostics.some((d) => d.event === 'subagent-pick-launch'), false, 'a refused pick records no launch');
  });

  // -------------------------------------------------------------------------------------------
  // Native mTLS owner row: a BRAND-NEW session has NO `ctm_sessions` row at
  // preparation time, so its owner row cannot be written there — the FK would fail. The launcher
  // therefore asks the preparation to DEFER it (`deferOwnerRowToSessionCreate`) and hands the exact
  // payload back as `leadTokenRow` on the ONE create transaction, which runs after `upsertSession`.
  // A restore/relaunch already has its row, so it keeps the old write-before-injection path
  // (defer=false) and builds no create payload at all. A FAILED preparation hands back no row, so
  // the create still runs with `leadTokenRow: null` (zero injection).
  // -------------------------------------------------------------------------------------------
  S.it('a NEW routed-pick session defers its native owner row to the create transaction', async () => {
    const createPayloads = [];
    const proxyInputs = [];
    // The launcher's owner row is NON-ENUMERABLE on the preparation result, exactly as the real
    // `prepareLeadWorkerProxy` returns it, so no spread/JSON copy above can carry the token.
    const ownerRow = { session_id: 'tab-sp', token: 'ctml_' + 'b'.repeat(32) };
    const out = await runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--resume', 'x'], leadRoute: null,
      resolveSubagentPick: async () => ROUTED_PICK,
      prepareLeadWorkerProxy: async (input) => {
        proxyInputs.push(input);
        const result = { ok: true, token: FAKE_TOKEN, env: {} };
        Object.defineProperty(result, 'ownerRow', { value: ownerRow, enumerable: false, writable: true, configurable: true });
        return result;
      },
      depsOverrides: {
        createSessionWithStartupTaskWithRetry: (payload) => { createPayloads.push(payload); return Promise.resolve(true); },
      },
    });

    assert.equal(proxyInputs.length, 1, 'the native carrier is prepared once');
    assert.equal(proxyInputs[0].deferOwnerRowToSessionCreate, true,
      'a NEW session has no ctm_sessions row yet, so the owner row is deferred to the create transaction');
    assert.equal(createPayloads.length, 1, 'the new session is still created through the one create transaction');
    assert.strictEqual(createPayloads[0].leadTokenRow, ownerRow,
      'the create payload carries the EXACT owner row the preparation handed back');
    assert.ok(out.spawn, 'the session still spawned');
  });

  // -------------------------------------------------------------------------------------------
  // Reproduced live: the route table lives only in the PROXY child, and
  // `oauth-proxy-supervisor` pushes it on spawn only inside `_replayLeadTokens`, which returns early
  // while no lead token exists yet. A brand-new native Claude session with a ROUTED pick is exactly
  // that first user, so its Agent child was refused with `deployment_revision_mismatch`. The launch
  // therefore has to hand the routed pick's ALIAS to the native carrier, which pushes that alias's
  // routes before any preparation/registration/persistence.
  // -------------------------------------------------------------------------------------------
  S.it('a routed pick hands its alias to the native carrier so the route table is pushed', async () => {
    const proxyInputs = [];
    const out = await runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--resume', 'x'], leadRoute: null,
      resolveSubagentPick: async () => ROUTED_PICK,
      prepareLeadWorkerProxy: async (input) => { proxyInputs.push(input); return { ok: true, token: FAKE_TOKEN, env: {} }; },
      depsOverrides: {
        createSessionWithStartupTaskWithRetry: () => Promise.resolve(true),
      },
    });

    assert.equal(proxyInputs.length, 1, 'the native carrier is prepared exactly once');
    assert.equal(proxyInputs[0].pickRouteAlias, ROUTED_PICK.alias,
      "the routed pick's alias travels with the preparation — the launcher pushes ITS route table");
    assert.ok(out.spawn, 'the launch still spawns');
  });

  S.it('a RESTORE never defers the owner row and builds no create payload', async () => {
    const createPayloads = [];
    const proxyInputs = [];
    const out = await runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--resume', 'x'], leadRoute: null, msg: { _isRestore: true },
      resolveSubagentPick: async () => ROUTED_PICK,
      prepareLeadWorkerProxy: async (input) => { proxyInputs.push(input); return { ok: true, token: FAKE_TOKEN, env: {} }; },
      depsOverrides: {
        createSessionWithStartupTaskWithRetry: (payload) => { createPayloads.push(payload); return Promise.resolve(true); },
      },
    });

    assert.equal(proxyInputs.length, 1, 'a restore still prepares the native carrier');
    assert.equal(proxyInputs[0].deferOwnerRowToSessionCreate, false,
      'a restore already has its ctm_sessions row — the old write-before-injection path stays');
    assert.deepEqual(createPayloads, [], 'a restore re-inserts no startup_tasks/ctm_sessions row');
    assert.ok(out.spawn, 'the restore still spawned');
  });

  S.it('a failed native preparation still creates the session, with a null leadTokenRow', async () => {
    const createPayloads = [];
    const out = await runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--resume', 'x'], leadRoute: null,
      resolveSubagentPick: async () => ROUTED_PICK,
      prepareLeadWorkerProxy: async () => ({ ok: false, reason: 'token_failed' }),
      depsOverrides: {
        createSessionWithStartupTaskWithRetry: (payload) => { createPayloads.push(payload); return Promise.resolve(true); },
      },
    });

    assert.equal(createPayloads.length, 1, 'a failed preparation never blocks the create');
    assert.equal(createPayloads[0].leadTokenRow, null, 'no owner row was handed back, so none rides the create');
    assert.ok(out.spawn, 'the launch proceeds with zero injection');
  });

  // -------------------------------------------------------------------------------------------
  // A ROUTED Codex lead (its own `ctm-lead` route already reaches the proxy) with a ROUTED pick.
  // A Codex child always keeps the parent's provider -- the proxy -- so the role `-c` args name the
  // worker alias and the proxy's per-request swap re-targets it to the pick. No `prepareLeadWorkerProxy`
  // (that is the native-Claude-lead path only; `leadProxy` is null for a codex plan).
  // -------------------------------------------------------------------------------------------
  S.it('routed Codex lead + routed pick prepends the role -c items, writes the worker-alias role file, and never calls prepareLeadWorkerProxy', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-pick-lr-'));
    try {
      const LEAD = { routeId: 'r1', model: 'deepseek-v4p1-flash', contextWindow: 1000000 };
      const baseArgs = ['-m', 'gpt-5.6-terra', 'resume', 'abc'];
      const baseline = await runSubagentPickLaunch({ createAgentType: 'codex', args: [...baseArgs], getDataDir: () => dataDir, leadRoute: LEAD });
      assert.ok(baseline.spawn, 'the routed-codex baseline spawned a PTY');
      assert.equal(baseline.out.providerState.session.lead_route.route_id, 'r1', 'the baseline really is a routed codex lead');

      let proxyCalls = 0;
      const routed = await runSubagentPickLaunch({
        createAgentType: 'codex', args: [...baseArgs], getDataDir: () => dataDir, leadRoute: LEAD,
        resolveSubagentPick: async () => ({ kind: 'routed', agent: 'codex', model: 'gpt-6-luna', routeId: 'r1', alias: 'r1', effort: '', source: 'session', metadataRevision: 'a'.repeat(64) }),
        prepareLeadWorkerProxy: async () => { proxyCalls += 1; return { ok: true, token: FAKE_TOKEN, env: { ...FAKE_ENV } }; },
      });

      assert.equal(proxyCalls, 0, 'a codex plan carries no leadProxy -- never a proxy registration');
      // The role `-c` items are PREPENDED (same shape as the case above): 12 items, then the routed-lead baseline argv.
      const args = routed.spawn.args;
      assert.equal(args.length, 12 + baseline.spawn.args.length, '12 prepended -c items');
      assert.deepEqual(args.slice(12), baseline.spawn.args, 'the routed-lead baseline argv is unchanged and follows the -c block');
      assert.equal(args.slice(0, 12).filter((a) => a === '-c').length, 6, '6 -c flags (3 roles x 2 settings)');
      // The role file names the RESERVED worker alias (imported, never respelled) -- the proxy swaps it.
      const hash16 = require('node:crypto').createHash('sha256').update(S.WORKER_MODEL_ALIAS + '\n').digest('hex').slice(0, 16);
      const rolePath = path.join(dataDir, 'codex-subagent-roles', hash16 + '.toml');
      assert.equal(fs.readFileSync(rolePath, 'utf8'), 'model = "' + S.WORKER_MODEL_ALIAS + '"\n');
      // Zero env change: no CLAUDE_CODE_SUBAGENT_MODEL*, no proxy keys -- nothing at all.
      assert.deepEqual(spawnEnvOf(routed), spawnEnvOf(baseline), 'a routed codex pick injects no env');
      for (const key of ['CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL_FORCE', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']) {
        assert.equal(key in spawnEnvOf(routed), false, key + ' must not be set on a routed codex lead');
      }
      // A routed Codex pick installs the SAME native-child role file, and this one names no
      // effort, so the launch claims the KNOWN 'no role effort override' state -- not unknown.
      assert.deepEqual(routed.out.providerState.session.subagent_pick, { kind: 'routed', model: 'gpt-6-luna', effort: '', source: 'session', origin: '' });
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  // The Codex-native-subagent pick-enforcement rule:
  // a Codex lead with NO lead route resolves `unservable` -- a ROUTED stored lane its
  // native children cannot reach -- so the spawn argv carries CODEX_NATIVE_SUBAGENT_DENY_ARGS
  // PREPENDED exactly once, with no env change, no role file, and the fact on the diagnostic. The
  // launch PLAN itself is byte-identical to the base plan: the prefix is applied after it.
  S.it('Codex lead with NO lead route + unservable pick prepends the deny prefix once, writes no role file, and records subagent-pick-unservable', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-pick-lr5b-'));
    try {
      const baseArgs = ['-m', 'gpt-5.6-terra', 'resume', 'abc'];
      const base = await runSubagentPickLaunch({ createAgentType: 'codex', args: [...baseArgs], getDataDir: () => dataDir, leadRoute: null });
      const probeCalls = [];
      const unservable = await runSubagentPickLaunch({
        createAgentType: 'codex', args: [...baseArgs], getDataDir: () => dataDir, leadRoute: null,
        resolveSubagentPick: async () => ({ kind: 'unservable', agent: 'codex', reason: 'codex_lead_not_on_proxy', source: 'session' }),
        depsOverrides: { probeCodexVersion: async (bin) => { probeCalls.push(bin); return '0.165.0'; } },
      });

      // The version probe is asked about the binary THIS launch spawns, exactly once.
      assert.deepEqual(probeCalls, ['codex'], 'the deny is gated on the spawned binary version, probed once');
      assert.deepEqual(spawnEnvOf(unservable), spawnEnvOf(base), 'the deny is argv-only: env is untouched');
      assert.deepEqual(unservable.spawn.args, [...S.CODEX_NATIVE_SUBAGENT_DENY_ARGS, ...base.spawn.args],
        'the base argv is unchanged and follows the deny prefix');
      assert.equal(unservable.spawn.args.slice(0, S.CODEX_NATIVE_SUBAGENT_DENY_ARGS.length).join('\u0000'),
        S.CODEX_NATIVE_SUBAGENT_DENY_ARGS.join('\u0000'), 'the prefix is the constant, in order');
      assert.equal(unservable.spawn.args.filter((a) => a === 'agents.enabled=false').length, 1,
        'the deny prefix appears exactly once');
      assert.equal(unservable.spawn.args.filter((a) => a === 'features.multi_agent_v2.disable_native_tools=true').length, 1);
      assert.equal(unservable.spawn.args.length, base.spawn.args.length + S.CODEX_NATIVE_SUBAGENT_DENY_ARGS.length);
      // No role file: the planner returns roleFile:null for `unservable`, so the role-file block is
      // skipped exactly as it was before.
      const roleDir = path.join(dataDir, 'codex-subagent-roles');
      assert.equal(fs.existsSync(roleDir), false, 'no role file directory is created');
      const ev = unservable.diagnostics.find((d) => d.event === 'subagent-pick-unservable');
      assert.ok(ev, 'the refusal is diagnosable');
      assert.deepEqual(ev.detail, { reason: 'codex_lead_not_on_proxy', nativeSubagents: 'disabled', codexVersion: '0.165.0' });
      // The LAUNCH PLAN's argv is byte-identical to the base plan's -- the deny prefix is
      // applied AFTER the plan, at _applySubagentPickToSpawn, so the launch-plan golden matrix in
      // tests/launch-plan-mcp-profile.test.js stays untouched (verified green).
      // The session payload states what this launch DID (the recorded fact), not today's rule.
      assert.equal(unservable.out.providerState.session.subagent_pick.native_subagents, 'disabled');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  // `features.multi_agent_v2.disable_native_tools` is unknown to Codex < 0.163.0, which exits 1
  // at config load -- so a qualified-but-old Codex (CTM's own floor is 0.162.1) must launch the
  // byte-identical baseline. The probed version is still recorded, so the launch truth stays honest.
  S.it('a Codex below the deny-key floor spawns the baseline argv and records codexVersion', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-pick-lr5c-'));
    try {
      const baseArgs = ['-m', 'gpt-5.6-terra', 'resume', 'abc'];
      const base = await runSubagentPickLaunch({ createAgentType: 'codex', args: [...baseArgs], getDataDir: () => dataDir, leadRoute: null });
      const old = await runSubagentPickLaunch({
        createAgentType: 'codex', args: [...baseArgs], getDataDir: () => dataDir, leadRoute: null,
        resolveSubagentPick: async () => ({ kind: 'unservable', agent: 'codex', reason: 'codex_lead_not_on_proxy', source: 'session' }),
        depsOverrides: { probeCodexVersion: async () => '0.162.1' },
      });

      assert.deepEqual(old.spawn.args, base.spawn.args, '0.162.1 cannot load the deny key: the argv is the base argv');
      assert.equal(old.spawn.args.some((a) => a.includes('disable_native_tools')), false, 'no deny token is prepended');
      assert.deepEqual(spawnEnvOf(old), spawnEnvOf(base), 'and zero env');
      assert.equal(fs.existsSync(path.join(dataDir, 'codex-subagent-roles')), false, 'no role file directory is created');
      const ev = old.diagnostics.find((d) => d.event === 'subagent-pick-unservable');
      assert.ok(ev, 'the pick is still diagnosable');
      assert.deepEqual(ev.detail, { reason: 'codex_lead_not_on_proxy', nativeSubagents: '', codexVersion: '0.162.1' });
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  // A probe that throws (or answers nothing) reads as UNKNOWN -- no deny, never a blocked
  // launch -- and the failure is reported BEFORE the unservable fact it explains.
  S.it('a throwing probe yields the baseline argv and records subagent-pick-version-probe-failed first', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-pick-lr5d-'));
    try {
      const baseArgs = ['-m', 'gpt-5.6-terra', 'resume', 'abc'];
      const base = await runSubagentPickLaunch({ createAgentType: 'codex', args: [...baseArgs], getDataDir: () => dataDir, leadRoute: null });
      const threw = await runSubagentPickLaunch({
        createAgentType: 'codex', args: [...baseArgs], getDataDir: () => dataDir, leadRoute: null,
        resolveSubagentPick: async () => ({ kind: 'unservable', agent: 'codex', reason: 'codex_lead_not_on_proxy', source: 'session' }),
        depsOverrides: { probeCodexVersion: async () => { throw new Error('codex --version exploded'); } },
      });

      assert.deepEqual(threw.spawn.args, base.spawn.args, 'an unreadable version never denies: the argv is the base argv');
      assert.deepEqual(spawnEnvOf(threw), spawnEnvOf(base), 'and zero env');
      const probeFailed = threw.diagnostics.findIndex((d) => d.event === 'subagent-pick-version-probe-failed');
      const unservable = threw.diagnostics.findIndex((d) => d.event === 'subagent-pick-unservable');
      assert.ok(probeFailed >= 0, 'the probe failure is reported');
      assert.match(threw.diagnostics[probeFailed].detail.detail, /codex --version exploded/);
      assert.ok(unservable > probeFailed, 'the failure precedes the refusal it explains');
      assert.equal(threw.diagnostics[unservable].detail.codexVersion, '', 'an unprobed version reads as unknown');
      assert.equal(threw.diagnostics[unservable].detail.nativeSubagents, '', 'and no deny was applied');
      assert.ok(threw.spawn, 'the launch was never blocked');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  // The probe is paid ONLY by a denied Codex pick -- a Claude lead and a Codex `inherit` pick
  // (which a native child already satisfies) must never spawn a version probe.
  S.it('a Claude lead and a Codex inherit pick never probe the binary version', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-pick-lr5e-'));
    try {
      let probeCalls = 0;
      const probeCodexVersion = async () => { probeCalls += 1; return '0.165.0'; };
      await runSubagentPickLaunch({ createAgentType: 'claude', args: ['--resume', 'x'], depsOverrides: { probeCodexVersion } });
      await runSubagentPickLaunch({
        createAgentType: 'codex', args: ['-m', 'gpt-5.6-terra', 'resume', 'abc'], getDataDir: () => dataDir, leadRoute: null,
        resolveSubagentPick: async () => ({ kind: 'unservable', agent: 'codex', reason: 'codex_inherit_unenforceable', source: 'session' }),
        depsOverrides: { probeCodexVersion },
      });
      assert.equal(probeCalls, 0, 'neither a Claude lead nor a Codex inherit pick probes the version');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  S.it('an inherit-unenforceable Codex pick and any Claude unservable pick inject ZERO argv', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-pick-lr5b-zero-'));
    try {
      const baseArgs = ['-m', 'gpt-5.6-terra', 'resume', 'abc'];
      const base = await runSubagentPickLaunch({ createAgentType: 'codex', args: [...baseArgs], getDataDir: () => dataDir, leadRoute: null });
      const inherit = await runSubagentPickLaunch({
        createAgentType: 'codex', args: [...baseArgs], getDataDir: () => dataDir, leadRoute: null,
        resolveSubagentPick: async () => ({ kind: 'unservable', agent: 'codex', reason: 'codex_inherit_unenforceable', source: 'session' }),
      });
      assert.deepEqual(inherit.spawn.args, base.spawn.args, 'an inherit pick is "same as lead": nothing to deny');
      assert.deepEqual(spawnEnvOf(inherit), spawnEnvOf(base), 'and zero env');
      assert.equal(inherit.diagnostics.find((d) => d.event === 'subagent-pick-unservable').detail.nativeSubagents, '',
        'the recorded fact says this launch did NOT deny native sub-agents');

      const claudeBase = await runSubagentPickLaunch({ createAgentType: 'claude', args: ['--resume', 'x'] });
      const claude = await runSubagentPickLaunch({
        createAgentType: 'claude', args: ['--resume', 'x'],
        resolveSubagentPick: async () => ({ kind: 'unservable', agent: 'claude', reason: 'codex_lead_not_on_proxy', source: 'session' }),
      });
      assert.deepEqual(claude.spawn.args, claudeBase.spawn.args, 'a Claude pick is env-only: no Codex native tool to unregister');
      assert.deepEqual(spawnEnvOf(claude), spawnEnvOf(claudeBase), 'and nothing is injected for an unservable Claude pick');
      assert.equal(claude.diagnostics.find((d) => d.event === 'subagent-pick-unservable').detail.nativeSubagents, '');
      assert.equal(fs.existsSync(path.join(dataDir, 'codex-subagent-roles')), false, 'no role file directory is created');
      // Resolver half is covered by tests/subagent-pick.test.js
      // "a routed codex pick with no lead route is unservable without consulting readiness" (that file is not owned here).
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------------------------
  // the REAL launch seam for an OpenCode LEAD. Its pick rides OPENCODE_CONFIG_CONTENT -- OpenCode's
  // inline runtime config, merged OVER the file config for this process only -- naming the pick's
  // model on OpenCode's own built-in subagents (agent.general.model / agent.explore.model). CTM
  // writes no OpenCode config file, injects no argv and registers no lead proxy for this lane.
  // -------------------------------------------------------------------------------------------
  // -------------------------------------------------------------------------------------------
  // The session
  // id CTM mints for an OpenCode 2.x launch (`--session ses_<uuid without dashes>`) is persisted as
  // the tab's `agentSessionId` at spawn, exactly like Claude's `--session-id` is. It rides the
  // launch-params bag server.js already forwards (`_launchParams`), deliberately NOT
  // `_injectedSessionId` -- that one drives Claude-only JSONL/project-dir side effects.
  // -------------------------------------------------------------------------------------------
  S.it('an OpenCode v2 create persists the minted session id as agentSessionId', async () => {
    const minted = 'ses_' + 'a1b2c3d4'.repeat(4);
    const persisted = [];
    const out = await runSubagentPickLaunch({
      createAgentType: 'opencode', args: ['--standalone', '--session', minted],
      launchParams: { _injectedOpencodeSessionId: minted },
      depsOverrides: {
        createSessionWithStartupTaskWithRetry: (writeArgs) => { persisted.push(writeArgs); return Promise.resolve(true); },
      },
    });
    assert.ok(out.spawn, 'the opencode v2 launch spawned');
    assert.equal(persisted.length, 1, 'exactly one atomic startup_tasks + agent_sessions write');
    assert.equal(persisted[0].sessionData.agentSessionId, minted,
      'the minted id is the tab resume id before any hook arrives');
    assert.equal(persisted[0].sessionData.provider, 'opencode');
  });

  S.it('opencode native names the pick on agent.general/agent.explore in OPENCODE_CONFIG_CONTENT and touches no argv', async () => {
    const base = await runSubagentPickLaunch({ createAgentType: 'opencode', args: [] });
    const native = await runSubagentPickLaunch({
      createAgentType: 'opencode', args: [],
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'opencode', model: 'zai-coding-plan/glm-5.3', effort: '', source: 'session' }),
    });
    assert.ok(native.spawn, 'the opencode native launch spawned');
    assert.deepEqual(spawnEnvOf(native), {
      ...spawnEnvOf(base),
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        agent: { general: { model: 'zai-coding-plan/glm-5.3' }, explore: { model: 'zai-coding-plan/glm-5.3' } },
      }),
    }, 'exactly one env key is added: the inline runtime config naming both built-in subagents');
    assert.deepEqual(native.spawn.args, base.spawn.args, 'an opencode native pick never touches argv');
  });

  S.it('opencode native merges OVER a launch env OPENCODE_CONFIG_CONTENT instead of replacing it', async () => {
    const out = await runSubagentPickLaunch({
      createAgentType: 'opencode', args: [],
      env: { ...BASE_ENV, OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: 'x', agent: { build: { model: 'a/b' } } }) },
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'opencode', model: 'zai-coding-plan/glm-5.3', effort: '', source: 'session' }),
    });
    assert.deepEqual(JSON.parse(spawnEnvOf(out).OPENCODE_CONFIG_CONTENT), {
      theme: 'x',
      agent: {
        build: { model: 'a/b' },
        general: { model: 'zai-coding-plan/glm-5.3' },
        explore: { model: 'zai-coding-plan/glm-5.3' },
      },
    }, 'every other key survives verbatim; both built-in subagents get the pick');
    assert.equal(spawnEnvOf(out).FOO, '1', 'the rest of the launch env is untouched');
  });

  S.it('opencode inherit and unservable picks are zero injection (env and argv byte-identical)', async () => {
    const base = await runSubagentPickLaunch({ createAgentType: 'opencode', args: [] });
    for (const pick of [
      { kind: 'inherit', agent: 'opencode', source: 'vendor' },
      { kind: 'unservable', agent: 'opencode', reason: 'opencode_routed_requires_mcp', source: 'session' },
    ]) {
      const out = await runSubagentPickLaunch({ createAgentType: 'opencode', args: [], resolveSubagentPick: async () => pick });
      assert.deepEqual(spawnEnvOf(out), spawnEnvOf(base), pick.kind + ': spawn env is byte-identical');
      assert.deepEqual(out.spawn.args, base.spawn.args, pick.kind + ': spawn argv is byte-identical');
      assert.equal('OPENCODE_CONFIG_CONTENT' in spawnEnvOf(out), false, pick.kind + ' names no opencode config');
    }
  });

  // -------------------------------------------------------------------------------------------
  // The Memda MCP server for an OpenCode LEAD. CTM writes NO OpenCode config file;
  // the entry rides the SAME inline OPENCODE_CONFIG_CONTENT document the pick uses, merged at spawn
  // time AFTER the pick so neither can drop the other. The entry comes through the deps getter:
  // absent (every harness before this change) => byte-identical, and only an OpenCode LEAD is eligible.
  // -------------------------------------------------------------------------------------------
  const MEMDA_MCP_ENTRY = () => ({ command: '/n', args: ['/s.js'] });
  const MEMDA_MCP_DOC = { mcp: { 'memda': { type: 'local', command: ['/n', '/s.js'], enabled: true } } };

  S.it('an opencode lead spawn carries mcp.memda inline; with a native pick both ride one document', async () => {
    const base = await runSubagentPickLaunch({ createAgentType: 'opencode', args: [] });
    assert.equal('OPENCODE_CONFIG_CONTENT' in spawnEnvOf(base), false, 'no dep => today\'s launch, no config key');

    const withMcp = await runSubagentPickLaunch({ createAgentType: 'opencode', args: [], opencodeMemdaMcp: MEMDA_MCP_ENTRY });
    assert.ok(withMcp.spawn, 'the opencode lead launched');
    assert.deepEqual(spawnEnvOf(withMcp), {
      ...spawnEnvOf(base), OPENCODE_CONFIG_CONTENT: JSON.stringify(MEMDA_MCP_DOC),
    }, 'exactly one env key is added: the inline runtime config naming the memda MCP server');
    assert.deepEqual(withMcp.spawn.args, base.spawn.args, 'the MCP entry never touches argv');

    const native = await runSubagentPickLaunch({
      createAgentType: 'opencode', args: [], opencodeMemdaMcp: MEMDA_MCP_ENTRY,
      resolveSubagentPick: async () => ({ kind: 'native', agent: 'opencode', model: 'zai-coding-plan/glm-5.3', effort: '', source: 'session' }),
    });
    assert.deepEqual(JSON.parse(spawnEnvOf(native).OPENCODE_CONFIG_CONTENT), {
      agent: { general: { model: 'zai-coding-plan/glm-5.3' }, explore: { model: 'zai-coding-plan/glm-5.3' } },
      mcp: { 'memda': { type: 'local', command: ['/n', '/s.js'], enabled: true } },
    }, 'the pick models AND the mcp entry are both present -- the merge is over the pick, not instead of it');
  });

  S.it('only an opencode LEAD is eligible: a claude lead and an opencode WORKER are byte-identical', async () => {
    for (const [label, opts] of [
      ['claude lead', { createAgentType: 'claude', args: ['--resume', 'x'] }],
      ['opencode worker', { createAgentType: 'opencode', args: [], msg: { agentRole: 'worker' } }],
    ]) {
      const base = await runSubagentPickLaunch({ ...opts });
      const withDep = await runSubagentPickLaunch({ ...opts, opencodeMemdaMcp: MEMDA_MCP_ENTRY });
      assert.deepEqual(spawnEnvOf(withDep), spawnEnvOf(base), label + ': spawn env is byte-identical');
      assert.deepEqual(withDep.spawn.args, base.spawn.args, label + ': spawn argv is byte-identical');
    }
  });

  S.it('a THROWING entry dep records opencode-memda-mcp-failed and the launch proceeds without it', async () => {
    const base = await runSubagentPickLaunch({ createAgentType: 'opencode', args: [] });
    const out = await runSubagentPickLaunch({
      createAgentType: 'opencode', args: [],
      opencodeMemdaMcp: () => { throw new Error('resolveRealNode failed'); },
    });
    assert.ok(out.spawn, 'a failed entry never blocks the launch');
    assert.deepEqual(spawnEnvOf(out), spawnEnvOf(base), 'the launch is exactly today\'s');
    assert.deepEqual(out.diagnostics.filter((d) => d.event === 'opencode-memda-mcp-failed'),
      [{ id: 'tab-sp', event: 'opencode-memda-mcp-failed', detail: { message: 'resolveRealNode failed' } }]);
  });

  S.it('a null entry (explicit opt-out) is a no-op, never an empty config', async () => {
    const base = await runSubagentPickLaunch({ createAgentType: 'opencode', args: [] });
    const out = await runSubagentPickLaunch({ createAgentType: 'opencode', args: [], opencodeMemdaMcp: () => null });
    assert.deepEqual(spawnEnvOf(out), spawnEnvOf(base));
    assert.equal(out.diagnostics.some((d) => d.event === 'opencode-memda-mcp-failed'), false, 'null is not a failure');
  });
// ---------------------------------------------------------------------------------------------
// Mechanism coverage: the SAME real provider seam, driven with a
// REAL private lifetime capture. Each case gets its OWN valid tuple, drives the PTY through the harness's
// overridable factory, and proves the exit with an ACTUAL hosted event — never a forged boolean.
// ---------------------------------------------------------------------------------------------
S.describe('native spawn-boundary ordering and retention', () => {
  const lifetime = require('../../../lib/session-create/native-lead-lifetime');
  const FP = 'b'.repeat(64);
  const REF = 'c'.repeat(32);
  const HOSTED_EXIT = Object.freeze({ exitCode: 0, signal: 0, spawnFailed: false, exitSource: 'eof' });
  const SYNTHETIC_EXIT = Object.freeze({ exitCode: 0, signal: 0, hostClosed: true });
  let boundarySequence = 0;

  function nativeFixture(label) {
    boundarySequence += 1;
    const sessionId = `tab-sp-${label}-${boundarySequence}`;
    const generation = 41 + boundarySequence;
    const providerThreadId = `native-${label}-thread-${boundarySequence}`;
    const events = [];
    const leaseState = { commits: 0, releases: 0 };
    const lease = {
      fingerprint: FP, settingsRef: REF, endpoint: 'https://127.0.0.1:3460/native-lead/v1',
      // The REAL pure rewrite, so the "original caller settings survive" case exercises a genuine
      // REPLACEMENT of the effective flag rather than an append that would make the assertion vacuous.
      applyToArgs(args) { return { ok: true, ...require('../../../lib/native-lead-settings-argv').replaceClaudeSettingsArg(args, { settingsPath: '/private/attempt/settings.json' }) }; },
      commit() { leaseState.commits += 1; return true; },
      isCommitted: () => leaseState.commits > 0,
      async release() { leaseState.releases += 1; return { ok: true, filesRemoved: true }; },
    };
    const ownership = { token: `ctml_native_${label}_${boundarySequence}`, ctmSessionId: sessionId,
      processGeneration: generation, providerThreadId, nativeTransport: 'mtls-v1',
      nativeCertFingerprint: FP, nativeSettingsRef: REF, purpose: 'native-claude-passthrough',
      alias: 'anthropic-oauth', routeId: null, model: null, staged: false };
    const registered = lifetime.rememberPreparedLeadRouteLifetime({
      sessionId, ownership, lease,
      rowRevoke: async () => { events.push('row'); return true; },
      grantRevoke: async () => { events.push('grant'); return true; },
    });
    assert.equal(registered.ok, true, `fixture registration failed: ${registered.reason}`);
    return { sessionId, generation, providerThreadId, lease, leaseState, ownership, capture: registered.capture, events };
  }

  const ROUTED = { kind: 'routed', agent: 'claude', model: 'deepseek-x', routeId: 'r1', alias: 'r1', effort: '', source: 'session', metadataRevision: 'a'.repeat(64) };

  function fakePty(exits) {
    return { pid: 4242, onData() {}, onExit(handler) { exits.push(handler); return { dispose() {} }; }, kill() {} };
  }

  // A provider-seam case that leaves a LIVE mock host tears down ONLY its own record —
  // through the production orchestration factory with a genuine hosted exit, awaited to full discharge.
  function teardownFixture(t, fx) {
    t.after(async () => {
      try {
        const factory = require('../../../lib/session-create/lead-route-launch')
          .createLeadRouteLifetimeCleanup({ sessionId: fx.sessionId, ownership: fx.ownership, hosted: true, deps: {} });
        await lifetime.runLeadRouteLifetimeCleanup(factory, HOSTED_EXIT, { reason: 'fixture-teardown' });
        await lifetime.releaseLeadRouteLifetime(fx.capture, { proof: true });
      } catch (error) {
        void error; // fixture teardown must never mask the case's own failure
      }
    });
  }

  function nativeRun(fx, depsOverrides = {}, extras = {}, ptyFactory = null) {
    const previous = spawnPtyFactory;
    if (ptyFactory) spawnPtyFactory = ptyFactory;
    return runSubagentPickLaunch({
      createAgentType: 'claude', args: ['--session-id', fx.providerThreadId],
      preparedLaunchPlan: { generation: fx.generation }, injectedSessionId: fx.providerThreadId,
      resolveSubagentPick: async () => ROUTED,
      prepareLeadWorkerProxy: async () => ({ ok: true, token: fx.ownership.token, env: {}, ownership: fx.ownership,
        lifetimeCapture: fx.capture }),
      depsOverrides, ...extras,
    }).finally(() => { spawnPtyFactory = previous; });
  }

  S.it('commits the lease BEFORE the startup reservation is constructed, and installs the observer after spawn', async (t) => {
    const fx = nativeFixture('order');
    teardownFixture(t, fx);
    const ordering = [];
    const exits = [];
    const out = await nativeRun(fx, {
      createPtyStartupReservation: () => {
        ordering.push(`reservation:commits=${fx.leaseState.commits},observers=${exits.length}`);
        return { attach: () => ({ bufferedBytes: 0 }), status: () => ({ earlyExit: false }), getBufferedExitEvent: () => null };
      },
    }, {}, () => { ordering.push('spawn'); return fakePty(exits); });
    assert.ok(out.spawn, 'the launch reaches the real spawn seam');
    assert.deepEqual(ordering, ['spawn', 'reservation:commits=1,observers=1'],
      'commit AND the independent observer are both in place before the reservation is constructed');
    assert.equal(fx.leaseState.releases, 0, 'nothing is released while the host is alive');
  });

  S.it('retains CONSUMED files across a reservation-setup throw and releases them only on the delivered ACTUAL exit event', async () => {
    const fx = nativeFixture('rollback');
    const exits = [];
    await assert.rejects(nativeRun(fx, {
      createPtyStartupReservation: () => { throw new Error('reservation construction failed'); },
    }, {}, () => fakePty(exits)), /reservation construction failed/);

    assert.equal(fx.leaseState.commits, 1, 'the process consumed the lease before the failure');
    assert.equal(fx.leaseState.releases, 0, 'a consumed attempt is NEVER released by a rollback');
    assert.equal(exits.length, 1, 'the independent observer survives the rollback seam');
    // A forged intent alone must NOT release the files: the record has no proof yet.
    const forged = await lifetime.releaseLeadRouteLifetime(fx.capture, { proof: true });
    assert.equal(forged.filesRetained, true, "a caller-supplied proof cannot delete a consumed host's files");
    assert.equal(fx.leaseState.releases, 0);
    // The ACTUAL hosted exit event, on the observer that was installed for this process, is the proof.
    exits[0](HOSTED_EXIT);
    await lifetime.releaseLeadRouteLifetime(fx.capture, { proof: true });
    assert.equal(fx.leaseState.releases, 1, 'the delivered real exit completes the cleanup exactly once');
    assert.deepEqual(fx.events, ['row', 'grant'], 'the exact owner phases ran exactly once');
    assert.equal(lifetime.getLeadRouteLifetimeMetadata(fx.ownership), null, 'and the association is retired');
  });

  S.it('carries the generated settings ONLY in the spawn argv — session args stay the caller\'s originals', async (t) => {
    const fx = nativeFixture('argv');
    teardownFixture(t, fx);
    // Only VALID known CLI flags plus UNKNOWN SETTINGS JSON FIELDS. An unsupported
    // CLI arity is (correctly) refused by the real vendor scanner, which would stop the spawn — that refusal
    // has its own tests and must not be used to prove preservation.
    const callerSettings = '{"hooks":{"PreToolUse":[]},"env":{"A":"1"},"unknownFutureField":{"keep":true}}';
    const callerArgs = ['--chrome', '--model', 'claude-opus-5', '--effort', 'high', `--settings=${callerSettings}`];
    const out = await nativeRun(fx, {
      createPtyStartupReservation: () => ({ attach: () => ({ bufferedBytes: 0 }), status: () => ({ earlyExit: false }), getBufferedExitEvent: () => null }),
    }, { args: [...callerArgs] });
    const spawned = out.spawn;
    assert.ok(spawned, 'the PTY was spawned');
    // The caller used the EQUALS spelling, and the real pure rewrite preserves that
    // spelling (it replaces the value inside the agreed span) — so the effective settings is asserted with the
    // REAL parser rather than by guessing at token shape.
    const { locateClaudeSettingsArg, projectClaudeSettingsArg } = require('../../../lib/native-lead-settings-argv');
    const spawnProjection = projectClaudeSettingsArg(spawned.args);
    assert.equal(spawnProjection.present, true, 'the spawn argv carries an effective settings option');
    assert.equal(spawnProjection.value, '/private/attempt/settings.json',
      'and its effective value is the private payload');
    assert.equal(locateClaudeSettingsArg(spawned.args).source.inlineValue, true,
      'the caller\'s equals spelling is preserved by the real rewrite (no second shadowing flag)');
    for (const token of ['--chrome', '--model', 'claude-opus-5', '--effort', 'high']) {
      assert.ok(spawned.args.includes(token), `${token} survives the rewrite`);
    }
    assert.equal(spawned.args.some((token) => token.includes('unknownFutureField')), false,
      'NO caller payload survives in the spawn argv');
    // The DTO/state side keeps the ORIGINAL argv, with the caller's own equals token byte-identical.
    assert.deepEqual(out.out.providerState.session.args, callerArgs, 'session.args is the original launch argv');
    const originalSettings = out.out.providerState.session.args.find((token) => token.startsWith('--settings='));
    assert.equal(originalSettings, `--settings=${callerSettings}`, 'the caller\'s equals token is unchanged');
    assert.ok(originalSettings.includes('unknownFutureField'), 'the caller\'s unknown settings content is preserved verbatim');
    assert.ok(originalSettings.includes('"env":{"A":"1"}'), 'and so is the caller\'s own env block');
    assert.equal(spawned.env.ANTHROPIC_API_KEY, BASE_ENV.ANTHROPIC_API_KEY, 'caller auth is preserved on the spawn env');
  });

  S.it('the PRODUCTION orchestration factory keeps a survivor\'s files on a synthetic event and releases them on a real one', async () => {
    const fx = nativeFixture('survivor');
    const routeLaunch = require('../../../lib/session-create/lead-route-launch');
    const lifetimeModule = require('../../../lib/session-create/native-lead-lifetime');
    const exits = [];
    const out = await nativeRun(fx, {
      createPtyStartupReservation: () => ({ attach: () => ({ bufferedBytes: 0 }), status: () => ({ earlyExit: false }), getBufferedExitEvent: () => null }),
    }, {}, () => fakePty(exits));
    assert.ok(out.spawn, 'the host is live');
    const factory = routeLaunch.createLeadRouteLifetimeCleanup({ sessionId: fx.sessionId, ownership: fx.ownership, hosted: true, deps: {} });
    assert.equal(factory.hasPrivateRecord, true);
    assert.equal(Object.keys(factory).includes('record'), false, 'the factory exposes public metadata only');

    const synthetic = await lifetimeModule.runLeadRouteLifetimeCleanup(factory, { exitCode: 0, signal: 0, hostClosed: true }, { reason: 'shutdown' });
    assert.equal(synthetic.filesRemoved, undefined, 'a synthetic hosted event never removes a survivor\'s files');
    assert.equal(fx.leaseState.releases, 0);
    const real = await lifetimeModule.runLeadRouteLifetimeCleanup(factory, HOSTED_EXIT, { reason: 'survivor-exit' });
    assert.equal(real.filesRemoved, true);
    assert.equal(fx.leaseState.releases, 1, 'the real event completes the cleanup exactly once');
  });

  S.it('a factory without the injected legacy revoker is a TYPED failure, never a silent success', async () => {
    const lifetimeModule = require('../../../lib/session-create/native-lead-lifetime');
    const routeLaunch = require('../../../lib/session-create/lead-route-launch');
    // No private record exists for this tuple, so the leaf must fall back to the caller's exact revoker.
    const ownership = { token: 'ctml_legacy_only', ctmSessionId: 'no-record-session', processGeneration: 7, providerThreadId: 't' };
    const bare = lifetimeModule.createNativeLeadRouteCleanup({ sessionId: 'no-record-session', ownership, hosted: true });
    const missing = await lifetimeModule.runLeadRouteLifetimeCleanup(bare, HOSTED_EXIT, { reason: 'exit' });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'lifetime_legacy_revoker_missing');

    // The production factory supplies the real revoker: the exact captured owner is revoked through it.
    const revoked = [];
    const orch = routeLaunch.createLeadRouteLifetimeCleanup({
      sessionId: 'no-record-session', ownership, hosted: true,
      deps: { supervisor: { revokeLeadToken: async (token) => { revoked.push(token); return { ok: true }; } }, store: { deleteSessionLeadToken: async () => 1 } },
    });
    const outcome = await lifetimeModule.runLeadRouteLifetimeCleanup(orch, HOSTED_EXIT, { reason: 'exit' });
    assert.equal(outcome.ok, true, 'the legacy/routed control still works through the orchestration factory');
    assert.deepEqual(revoked, ['ctml_legacy_only']);
    assert.equal(outcome.filesRemoved, false, 'a non-native owner has no native files to touch');
  });

  S.it('a generation that goes stale AFTER preparation never spawns, and its unconsumed files are released', async () => {
    const fx = nativeFixture('stale');
    const gate = { current: true };
    const exits = [];
    const out = await nativeRun(fx, {
      isLaunchGenerationCurrent: () => gate.current,
      createPtyStartupReservation: () => ({ attach: () => ({ bufferedBytes: 0 }), status: () => ({ earlyExit: false }), getBufferedExitEvent: () => null }),
    }, { prepareLeadWorkerProxy: async () => {
      gate.current = false;   // superseded while the launch plan ran
      return { ok: true, token: fx.ownership.token, env: {}, ownership: fx.ownership, lifetimeCapture: fx.capture };
    } }, () => fakePty(exits));
    assert.equal(out.spawn, undefined, 'a stale generation never reaches the spawn seam');
    // Await the ACTUAL cleanup settlement rather than sampling a counter.
    const settled = await lifetime.releaseLeadRouteLifetime(fx.capture, { proof: false });
    assert.equal(settled.filesRemoved, true, 'an unconsumed attempt releases its private files');
    assert.equal(fx.leaseState.commits, 0, 'and nothing was consumed');
    assert.equal(fx.leaseState.releases, 1);
    assert.equal(exits.length, 0, 'no observer is installed for a spawn that never happened');
  });
});

});