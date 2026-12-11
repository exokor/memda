'use strict';

// Provider-startup boundary coverage belongs with the integration tests.

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fsp = require('node:fs/promises');
const { Terminal } = require('@xterm/headless');
const provider = require('../lib/session-create/provider-process');

test('provider creation cannot spawn before a delayed restore seed is prepared', async () => {
  let releaseProbe;
  const probe = new Promise((resolve) => { releaseProbe = resolve; });
  const spawned = [];
  let terminalText = '';
  let resolveTerminal;
  const terminalDone = new Promise((resolve) => { resolveTerminal = resolve; });
  provider.configure(() => ({
    CTM_CODEX_APPROVAL_PROXY_CANARY: false,
    CTM_CODEX_APPROVAL_PROXY_SHADOW: false,
    approvalAgent: null,
    beginCodexApprovalProxyPreparation: () => null,
    bindCodexApprovalProxyToPty: () => null,
    getDataDir: () => '',
    getSession: () => null,
    handleCreate: () => {},
    recordSessionDiagnostic: () => {},
    _prepareRestoredScrollbackSeed: async () => { await probe; return { data: '\x1b[HOLD SAVED ANSWER', seedAligned: true, forwardDriftSeamRow: null }; },
    sessionInputAuthority: {}, sessionRegistry: new Map(), crypto: { randomUUID: () => 'epoch' },
    _useSessionHostProcessForPty: () => true, sessionHostManager: { isPooled: () => false },
    _perfTracker: { runSyncProbed: (_name, fn) => fn() },
    _spawnSessionPty: (options) => {
      spawned.push(options);
      const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
      term.write(options.initialHeadlessData, () => {
        term.write('\x1b[HCURRENT RESUMED ANSWER', () => {
          terminalText = term.buffer.active.getLine(0).translateToString(true);
          term.dispose();
          resolveTerminal();
        });
      });
      throw new Error('stop-after-spawn');
    },
    serverConfig: {}, codexConfigGuard: {}, codexPaths: {},
  }));
  const start = provider.prepareProviderSession({
    args: [], cmd: 'shell', createAgentType: 'shell', cwd: '/tmp', env: {}, id: 'restore-order',
    msg: {}, preparedLaunchPlan: { generation: 1 }, restoreSeedSnapshot: { data: 'old', archiveSeamRow: 1 }, ws: null,
    cols: 80, rows: 24, ptyStartupAttempt: {}, title: 't', label: 't', model_id: '', model_provider: '',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(spawned.length, 0, 'the live PTY must wait for the delayed archive probe/seed preparation');
  releaseProbe();
  await start;
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].initialHeadlessData, '\x1b[HOLD SAVED ANSWER');
  await terminalDone;
  assert.match(terminalText, /CURRENT RESUMED ANSWER/);
});

for (const hadOwner of [true, false]) {
test(`a same-id replacement during seed preparation is refused before spawn (existing=${hadOwner})`, async () => {
  let release; const pending = new Promise((resolve) => { release = resolve; });
  const initial = { _launchPlanGeneration: 1 }; const sessions = new Map(hadOwner ? [['same', initial]] : []);
  let spawns = 0;
  provider.configure(() => ({ CTM_CODEX_APPROVAL_PROXY_CANARY: false, CTM_CODEX_APPROVAL_PROXY_SHADOW: false,
    beginCodexApprovalProxyPreparation: () => null, getDataDir: () => '', getSession: (id) => sessions.get(id), handleCreate: () => {}, recordSessionDiagnostic: () => {},
    _prepareRestoredScrollbackSeed: async () => { await pending; return { data: 'seed' }; }, _spawnSessionPty: () => { spawns += 1; },
  }));
  const run = provider.prepareProviderSession({ args: [], cmd: 'shell', createAgentType: 'shell', cwd: '/tmp', env: {}, id: 'same', msg: {}, preparedLaunchPlan: { generation: 1 }, restoreSeedSnapshot: { data: 'old' }, ws: null });
  sessions.set('same', { _launchPlanGeneration: 1 }); release();
  assert.equal((await run).providerState, null); assert.equal(spawns, 0);
});
}

// Queue-origin admission added an await before seed preparation. The owner snapshot must cover
// BOTH awaits, including ordinary/null-origin launches, rather than moving the old replacement later.
for (const phase of ['queue', 'seed']) for (const hadOwner of [true, false]) {
  test(`same-id replacement while ${phase} admission is pending refuses spawn (existing=${hadOwner})`, async () => {
    let entered; const atBoundary = new Promise(resolve => { entered = resolve; });
    let release; const pending = new Promise(resolve => { release = resolve; });
    const id = `restore-${phase}-${hadOwner}`, sessions = new Map(hadOwner ? [[id, { _launchPlanGeneration: 1 }]] : []);
    let spawns = 0; const diagnostics = [];
    provider.configure(() => ({
      CTM_CODEX_APPROVAL_PROXY_CANARY: false, CTM_CODEX_APPROVAL_PROXY_SHADOW: false,
      dbModule: { getSessionQueueOrigin: async () => {
        if (phase === 'queue') { entered(); await pending; }
        return null;
      } },
      beginCodexApprovalProxyPreparation: () => null, bindCodexApprovalProxyToPty: () => null,
      getDataDir: () => '', getSession: key => sessions.get(key), handleCreate: () => {},
      recordSessionDiagnostic: (_id, event) => diagnostics.push(event),
      _prepareRestoredScrollbackSeed: async () => {
        if (phase === 'seed') { entered(); await pending; }
        return { data: 'seed' };
      },
      sessionInputAuthority: {}, sessionRegistry: sessions, crypto: { randomUUID: () => 'epoch' },
      _useSessionHostProcessForPty: () => true, sessionHostManager: { isPooled: () => false },
      _perfTracker: { runSyncProbed: (_name, fn) => fn() },
      _spawnSessionPty: () => { spawns++; throw new Error('unexpected stale spawn'); },
      serverConfig: {}, codexConfigGuard: {}, codexPaths: {},
    }));
    const run = provider.prepareProviderSession({ args: [], cmd: 'shell', createAgentType: 'shell',
      cwd: '/tmp', env: {}, id, msg: {}, preparedLaunchPlan: { generation: 1 },
      restoreSeedSnapshot: { data: 'old' }, ws: null, cols: 80, rows: 24,
      ptyStartupAttempt: {}, title: 't', label: 't', model_id: '', model_provider: '' });
    await atBoundary;
    const replacement = { _launchPlanGeneration: 1 };
    sessions.set(id, replacement); release();
    assert.equal((await run).providerState, null);
    assert.equal(spawns, 0, 'a same-generation replacement still supersedes the captured owner');
    assert.equal(sessions.get(id), replacement, 'the stale attempt cannot overwrite its replacement');
    assert.ok(diagnostics.includes('restore-seed-prepare-superseded'));
  });
}

test('seed preparation failure closes a prepared approval runtime and does not spawn', async () => {
  let closed = 0; let spawns = 0;
  provider.configure(() => ({ CTM_CODEX_APPROVAL_PROXY_CANARY: false, CTM_CODEX_APPROVAL_PROXY_SHADOW: false,
    beginCodexApprovalProxyPreparation: () => null, getDataDir: () => '', getSession: () => null, handleCreate: () => {}, recordSessionDiagnostic: () => {},
    _prepareRestoredScrollbackSeed: async () => { throw new Error('probe failed'); }, _spawnSessionPty: () => { spawns += 1; },
  }));
  const result = await provider.prepareProviderSession({ args: [], cmd: 'shell', createAgentType: 'shell', cwd: '/tmp', env: {}, id: 'fail', msg: { _codexApprovalProxyRuntime: { close: async () => { closed += 1; } } }, preparedLaunchPlan: { generation: 1 }, restoreSeedSnapshot: { data: 'old' }, ws: null });
  assert.equal(result.providerState, null); assert.equal(closed, 1); assert.equal(spawns, 0);
});

test('legacy pre-spawn mirror is destroyed when PTY spawn fails', async () => {
  const messages = [];
  provider.configure(() => ({ CTM_CODEX_APPROVAL_PROXY_CANARY: false, CTM_CODEX_APPROVAL_PROXY_SHADOW: false,
    beginCodexApprovalProxyPreparation: () => null, getDataDir: () => '', getSession: () => null, handleCreate: () => {}, recordSessionDiagnostic: () => {},
    _prepareRestoredScrollbackSeed: async () => ({ data: 'seed' }), sessionInputAuthority: {}, sessionRegistry: new Map(), crypto: { randomUUID: () => 'epoch' },
    _useSessionHostProcessForPty: () => false, _stateSyncSessionVisibility: () => 'hidden', headlessWorker: { postMessage: (m) => messages.push(m) },
    _perfTracker: { runSyncProbed: (_name, fn) => fn() }, _spawnSessionPty: () => { throw new Error('spawn failed'); }, serverConfig: {}, codexConfigGuard: {}, codexPaths: {}, sessionHostManager: { isPooled: () => false },
  }));
  await provider.prepareProviderSession({ args: [], cmd: 'shell', createAgentType: 'shell', cwd: '/tmp', env: {}, id: 'legacy-fail', msg: {}, preparedLaunchPlan: { generation: 1 }, restoreSeedSnapshot: { data: 'old' }, ws: null, cols: 80, rows: 24, ptyStartupAttempt: {}, title: 't', label: 't', model_id: '', model_provider: '' });
  assert.deepEqual(messages.map((m) => m.type), ['create', 'feed', 'destroy']);
});

// A provider
// process only ever exists under a DURABLE generation. This is the negative control for the
// removed Date.now() fallback — a missing or malformed plan generation must produce ZERO spawns
// (and zero seed preparation, zero approval-proxy preparation) rather than a timestamp owner.
test('a missing or malformed launch-plan generation refuses the launch with zero spawns', async () => {
  let spawns = 0; let seedPreparations = 0; let proxyPreparations = 0;
  const diagnostics = [];
  provider.configure(() => ({ CTM_CODEX_APPROVAL_PROXY_CANARY: false, CTM_CODEX_APPROVAL_PROXY_SHADOW: false,
    beginCodexApprovalProxyPreparation: () => { proxyPreparations += 1; return null; },
    getDataDir: () => '', getSession: () => null, handleCreate: () => {},
    recordSessionDiagnostic: (id, event, details) => diagnostics.push({ id, event, details }),
    _prepareRestoredScrollbackSeed: async () => { seedPreparations += 1; return { data: 'seed' }; },
    _spawnSessionPty: () => { spawns += 1; },
  }));
  for (const preparedLaunchPlan of [{}, undefined, { generation: 0 }, { generation: -3 }, { generation: 1.5 }, { generation: '7' }, { generation: Number.MAX_SAFE_INTEGER + 2 }]) {
    const result = await provider.prepareProviderSession({
      args: [], cmd: 'shell', createAgentType: 'shell', cwd: '/tmp', env: {}, id: 'no-generation',
      msg: {}, preparedLaunchPlan, restoreSeedSnapshot: { data: 'old' }, ws: null,
      cols: 80, rows: 24, ptyStartupAttempt: {}, title: 't', label: 't', model_id: '', model_provider: '',
    });
    assert.deepEqual(result, { handled: true, result: null }, `plan ${JSON.stringify(preparedLaunchPlan)} must be refused`);
  }
  assert.equal(spawns, 0, 'zero spawns after a failed generation check');
  assert.equal(seedPreparations, 0, 'no seed preparation before the generation is known');
  assert.equal(proxyPreparations, 0, 'no approval-proxy preparation before the generation is known');
  assert.equal(diagnostics.length, 7);
  assert.ok(diagnostics.every((row) => row.event === 'launch-generation-unavailable' && row.id === 'no-generation'));
  assert.ok(diagnostics.every((row) => row.details.reason === 'prepared_launch_plan_generation_required'));
});

// --- launch-path glue: selection resolution, env step, installer seam, selector pin ---
// The launch-path glue: the token-free selection resolution (pure selector + a DI origin probe, no
// DB/network/login), the env step applied to the FINAL child env before the role guard, the owned
// launcher installer DI seam and the selector pin. Every case drives the REAL owned functions with
// injected fixtures -- no real HOME write, no native CLI, no GitHub API and no child process.

const githubLaunchContext = require('../lib/github-launch-context');
// The owned launcher paths are production contract data (packages/shared/github-paths.js) and the shipped
// agent project directory comes from the repo's own resolver (packages/shared/repo-root.js#resolveAgentDir):
// neither is a directory name this test spells for itself.
const { resolveGithubPaths } = require('@memda/shared/github-paths');
const { resolveRepoRoot, resolveAgentDir } = require('@memda/shared/repo-root');
// The SAME canonical-key helper the production selector uses, so a project binding is keyed exactly
// as `resolvePlanGithubSelection` keys it (lowercased `github.com/owner/repo`) -- never a hand-typed
// near-miss that silently loses the binding.
const { normalizeGitRemote } = require('@memda/shared/github-account-selection');

const GH_A = '11111111-1111-4111-8111-111111111111';
const GH_B = '22222222-2222-4222-8222-222222222222';
const GH_MACHINE = 'MINTED-1';
const GH_HELPER = '/Users/x/.memda/bin/ctm-gh-credential';
const GH_REMOTE = 'git@github.com:Example/Repo.git';

function ghInputs({ explicitAccountId = null, bindings = { machine: null, projects: {} }, revision = 7 } = {}) {
  return {
    enabled: true, ctmSessionId: 'ctm-1', machineId: GH_MACHINE, ownerMachineId: GH_MACHINE,
    world: {
      revision,
      accounts: [
        { accountId: GH_A, login: 'acme-a', enabled: true, machineId: GH_MACHINE },
        { accountId: GH_B, login: 'acme-b', enabled: true, machineId: GH_MACHINE },
      ],
      bindings,
    },
    explicitAccountId, desiredSetting: null, helperPath: GH_HELPER, binDir: '/Users/x/.memda/bin',
  };
}

function ghSelection(overrides = {}) {
  return {
    accountId: GH_A, machineId: GH_MACHINE, login: 'acme-a', revision: 7, source: 'machine',
    helperPath: GH_HELPER, binDir: '/Users/x/.memda/bin', ...overrides,
  };
}

test('the plan phase resolves an explicit selector, and a project binding via the origin probe', async () => {
  const calls = [];
  const readOrigin = async (cwd) => { calls.push(cwd); return GH_REMOTE; };
  const explicit = await githubLaunchContext.resolvePlanGithubSelection({
    inputs: ghInputs({ explicitAccountId: GH_B }), cwd: '/work/proj', readOrigin,
  });
  assert.equal(explicit.selection.accountId, GH_B);
  assert.equal(explicit.selection.source, 'session');
  assert.equal(explicit.selection.login, 'acme-b');

  // A project binding beats the machine default, and the probe is handed the FINAL cwd (the resume
  // preflight's late effectiveCwd), never the caller's original one.
  const project = await githubLaunchContext.resolvePlanGithubSelection({
    inputs: ghInputs({ bindings: { machine: GH_A, projects: { [normalizeGitRemote(GH_REMOTE)]: GH_B } } }),
    cwd: '/work/effective', readOrigin,
  });
  assert.equal(project.selection.accountId, GH_B);
  assert.equal(project.selection.source, 'project');
  assert.deepEqual(calls, ['/work/effective'], 'the origin probe ran once, in the effective cwd');
});

test('no inputs resolves to null, and an unknown explicit selector is a fixed error (no fallback)', async () => {
  assert.deepEqual(
    await githubLaunchContext.resolvePlanGithubSelection({ inputs: null, cwd: '/work' }),
    { inputs: null, selection: null },
  );
  await assert.rejects(
    () => githubLaunchContext.resolvePlanGithubSelection({
      inputs: ghInputs({ explicitAccountId: '33333333-3333-4333-8333-333333333333' }),
      cwd: '/work', readOrigin: async () => null,
    }),
    (error) => error && error.code === 'account_unknown',
  );
});

test('two eligible accounts with no binding and no explicit selector is an explicit account_required (never a guessed default)', async () => {
  await assert.rejects(
    () => githubLaunchContext.resolvePlanGithubSelection({
      inputs: ghInputs(), cwd: '/work', readOrigin: async () => GH_REMOTE,
    }),
    (error) => error && error.code === 'account_required',
  );
});

test('the env step writes the trusted selection, quotes the owned helper and exports CTM_GITHUB_IDENTITY_FILE', () => {
  const helper = "/Users/x/.memda/bin/it's here/ctm-gh-credential";
  const base = { PATH: '/usr/bin', HOME: '/Users/x', MEMDA_GITHUB_ACCOUNT_ID: GH_B, KEEP: '1' };
  const next = githubLaunchContext.applyGithubLaunchEnv({
    baseEnv: base,
    plan: { githubLaunchEnabled: true, githubLaunchInputs: ghInputs(), githubSelection: ghSelection({ helperPath: helper }) },
    agentRole: '',
    instanceRole: 'primary',
    ctmDataDir: '/Users/x/.memda/data',
  });
  assert.equal(next.MEMDA_GITHUB_ACCOUNT_ID, GH_A, 'the inherited selector is replaced by OUR resolution');
  assert.equal(next.MEMDA_GITHUB_OWNER_MACHINE_ID, GH_MACHINE);
  assert.equal(next.MEMDA_GITHUB_BINDING_REVISION, '7');
  assert.equal(next.GIT_CONFIG_KEY_0, 'credential.https://github.com.helper');
  assert.equal(next.GIT_CONFIG_VALUE_0, '', 'the inherited helper list is reset first');
  assert.equal(next.GIT_CONFIG_VALUE_1, `!'/Users/x/.memda/bin/it'\\''s here/ctm-gh-credential'`,
    'the owned helper path is POSIX single-quoted, with embedded quotes escaped');
  assert.equal(next.GIT_CONFIG_KEY_2, 'credential.https://github.com.username');
  assert.equal(next.GIT_CONFIG_VALUE_2, 'acme-a');
  assert.equal(next.GIT_CONFIG_COUNT, '3');
  assert.equal(next.CTM_GITHUB_IDENTITY_FILE, '/Users/x/.memda/data/instance-id.json');
  assert.equal(next.KEEP, '1', 'unrelated env survives');
  assert.equal(base.GIT_CONFIG_COUNT, undefined, 'the caller env object is never mutated');
  // An OWNER launch keeps an unrelated VALID indexed entry (the builder APPENDS its
  // three owned entries, it never re-indexes the caller's away) and preserves the legacy transport.
  const withTransport = githubLaunchContext.applyGithubLaunchEnv({
    baseEnv: {
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Someone',
      GIT_CONFIG_PARAMETERS: "'safe.entry=1'",
    },
    plan: { githubLaunchEnabled: true, githubLaunchInputs: ghInputs(), githubSelection: ghSelection() },
    instanceRole: 'primary',
  });
  assert.equal(withTransport.GIT_CONFIG_KEY_0, 'user.name', 'unrelated indexed entry preserved');
  assert.equal(withTransport.GIT_CONFIG_KEY_1, 'credential.https://github.com.helper');
  assert.equal(withTransport.GIT_CONFIG_COUNT, '4');
  assert.equal(withTransport.GIT_CONFIG_PARAMETERS, "'safe.entry=1'", 'the legacy transport is preserved for an owner');
  // ...but a MALFORMED indexed transport is refused, never silently discarded (fail closed).
  assert.throws(
    () => githubLaunchContext.applyGithubLaunchEnv({
      baseEnv: { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Someone' },
      plan: { githubLaunchEnabled: true, githubLaunchInputs: ghInputs(), githubSelection: ghSelection() },
      instanceRole: 'primary',
    }),
    (error) => error && error.code === 'github_config_conflict',
    'a half-understood indexed transport is refused, never forwarded',
  );
  assert.throws(
    () => githubLaunchContext.applyGithubLaunchEnv({
      baseEnv: { GIT_CONFIG_KEY_bad: 'x' },
      plan: { githubLaunchEnabled: true, githubLaunchInputs: ghInputs(), githubSelection: ghSelection() },
      instanceRole: 'primary',
    }),
    (error) => error && error.code === 'github_config_conflict',
  );
  // An EMPTY trusted data dir writes neither key at all (the server never invents one).
  const noDir = githubLaunchContext.applyGithubLaunchEnv({
    baseEnv: { PATH: '/usr/bin' },
    plan: { githubLaunchEnabled: true, githubLaunchInputs: ghInputs(), githubSelection: ghSelection() },
    instanceRole: 'primary',
    ctmDataDir: '',
  });
  assert.equal(Object.prototype.hasOwnProperty.call(noDir, 'CTM_GITHUB_IDENTITY_FILE'), false);
});

test('a worker (even on a primary host) and a non-owner role lose selectors AND the scoped Git config', () => {
  const selection = ghSelection();
  const owned = githubLaunchContext.applyGithubLaunchEnv({
    baseEnv: { PATH: '/usr/bin' },
    plan: { githubLaunchEnabled: true, githubLaunchInputs: ghInputs(), githubSelection: selection },
    agentRole: '',
    instanceRole: 'primary',
  });
  for (const [agentRole, instanceRole] of [['worker', 'primary'], ['', 'test'], ['', undefined]]) {
    const next = githubLaunchContext.applyGithubLaunchEnv({
      baseEnv: { ...owned, GIT_CONFIG_COUNT: '4', GIT_CONFIG_KEY_3: 'user.name', GIT_CONFIG_VALUE_3: 'Someone' },
      plan: { githubLaunchEnabled: true, githubLaunchInputs: ghInputs(), githubSelection: selection },
      agentRole,
      instanceRole,
    });
    assert.equal(next.MEMDA_GITHUB_ACCOUNT_ID, undefined, `${instanceRole}/${agentRole} loses the selector`);
    assert.equal(next.GIT_CONFIG_VALUE_1, undefined, 'the owned helper entry is gone');
    assert.equal(next.GIT_CONFIG_KEY_0, 'user.name', 'a valid unrelated indexed entry is preserved and re-indexed');
    assert.equal(next.GIT_CONFIG_COUNT, '1');
    assert.equal(next.PATH, '/usr/bin', 'the rest of the env is untouched');
  }
});

test('a plan with no GitHub inputs leaves the caller env object unchanged', () => {
  const base = { PATH: '/usr/bin', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Someone' };
  const noService = githubLaunchContext.applyGithubLaunchEnv({ baseEnv: base, plan: { generation: 1 }, instanceRole: 'primary' });
  assert.equal(noService, base, 'a plan with no GitHub inputs returns the caller env object unchanged');
  assert.equal(githubLaunchContext.applyGithubLaunchEnv({ baseEnv: base, plan: null, instanceRole: 'primary' }), base, 'an absent plan is unchanged for an owner');
});

test('an enabled zero-account owner launch clears stale managed selectors and nothing else', () => {
  const base = {
    PATH: '/usr/bin', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Someone',
    MEMDA_GITHUB_ACCOUNT_ID: GH_B, MEMDA_GITHUB_OWNER_MACHINE_ID: GH_MACHINE, MEMDA_GITHUB_BINDING_REVISION: '9',
  };
  const next = githubLaunchContext.applyGithubLaunchEnv({
    baseEnv: base,
    plan: { githubLaunchEnabled: true, githubLaunchInputs: ghInputs(), githubSelection: null },
    instanceRole: 'primary',
  });
  assert.equal(next.MEMDA_GITHUB_ACCOUNT_ID, undefined, 'the stale managed selector is cleared');
  assert.equal(next.MEMDA_GITHUB_OWNER_MACHINE_ID, undefined);
  assert.equal(next.MEMDA_GITHUB_BINDING_REVISION, undefined);
  assert.equal(next.GIT_CONFIG_KEY_0, 'user.name', 'ordinary native git config is untouched');
  assert.equal(next.GIT_CONFIG_COUNT, '1');
  assert.equal(base.MEMDA_GITHUB_ACCOUNT_ID, GH_B, 'the caller env object is never mutated');
});

test('a worker or non-owner host is stripped even with NO plan and NO service', () => {
  const base = {
    PATH: '/usr/bin',
    MEMDA_GITHUB_ACCOUNT_ID: GH_B,
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.https://github.com.username', GIT_CONFIG_VALUE_0: 'acme-b',
  };
  for (const [agentRole, instanceRole] of [['worker', 'primary'], ['', 'test'], ['', undefined]]) {
    const next = githubLaunchContext.applyGithubLaunchEnv({ baseEnv: base, plan: null, agentRole, instanceRole });
    assert.equal(next.MEMDA_GITHUB_ACCOUNT_ID, undefined, `${agentRole}/${instanceRole}: selector stripped with no plan`);
    assert.equal(next.GIT_CONFIG_KEY_0, undefined, 'the host-scoped Git entry is stripped with no plan');
    assert.equal(next.GIT_CONFIG_COUNT, undefined);
    assert.equal(next.PATH, '/usr/bin', 'the rest of the env is untouched');
  }
});

test('the installer runs once for a selection, is a no-op for zero accounts, and refuses honestly', async () => {
  const calls = [];
  const installer = async (options) => { calls.push(options); return { ghBin: '/Users/x/.memda/bin/gh' }; };
  assert.equal(
    await githubLaunchContext.ensureOwnedGithubLaunchers({ selection: null, installer }),
    null,
    'zero accounts never install a launcher',
  );
  assert.deepEqual(calls, [], 'the installer was never called');
  const result = await githubLaunchContext.ensureOwnedGithubLaunchers({
    selection: ghSelection(), env: { HOME: '/Users/x' }, sourceRoot: '/repo', nodePath: '/usr/bin/node', installer,
  });
  assert.equal(result.ghBin, '/Users/x/.memda/bin/gh');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].nodePath, '/usr/bin/node');
  assert.equal(calls[0].sourceRoot, '/repo');
  // A failed install REFUSES the selected launch with a fixed code -- never a native/other fallback.
  await assert.rejects(
    () => githubLaunchContext.ensureOwnedGithubLaunchers({
      selection: ghSelection(), installer: async () => { throw new Error('disk on fire'); },
    }),
    (error) => error && error.code === 'cli_missing',
  );
  // A HOSTILE installer error is rebuilt from the allowlist: its code and message never travel.
  await assert.rejects(
    () => githubLaunchContext.ensureOwnedGithubLaunchers({
      selection: ghSelection(),
      installer: async () => { const error = new Error('boom <script>token'); error.code = 'evil'; throw error; },
    }),
    (error) => error && error.code === 'cli_missing' && !/script|token/.test(error.message),
  );
  // The refusal-shaping wrapper never throws: the zero-account path is a clean ok, a failure a code.
  assert.deepEqual(
    await githubLaunchContext.installGithubLaunchersForPlan({ plan: { githubSelection: null } }),
    { ok: true, code: null },
  );
  assert.deepEqual(
    await githubLaunchContext.installGithubLaunchersForPlan({
      plan: { githubSelection: ghSelection() }, installer: async () => { throw new Error('nope'); },
    }),
    { ok: false, code: 'cli_missing' },
  );
});

test('the trusted service read is a no-op without a service and records the fact', async () => {
  assert.deepEqual(
    await githubLaunchContext.readGithubLaunchSpecFields({ service: null, sessionId: 's1' }),
    { githubLaunchEnabled: false, githubLaunchInputs: null },
  );
  const calls = [];
  const service = { readLaunchInputs: async (args) => { calls.push(args); return ghInputs(); } };
  const fields = await githubLaunchContext.readGithubLaunchSpecFields({
    service, sessionId: 's1', explicitAccountId: undefined, agentRole: 'worker',
  });
  assert.equal(fields.githubLaunchEnabled, true, 'the service existed even when its own role refuses');
  assert.equal(fields.githubLaunchInputs.enabled, true);
  assert.deepEqual(calls[0], { sessionId: 's1', explicitAccountId: null, agentRole: 'worker' });
});

test('the plan-field helper resolves (or skips a warm refresh) and feeds the fingerprint', async () => {
  const fields = await githubLaunchContext.resolveGithubLaunchPlanFields({
    // The fixture intends account A: a bare two-account world with no binding is `account_required`,
    // so the explicit selector is what makes A the intended, deterministic choice here.
    spec: { githubLaunchEnabled: true, githubLaunchInputs: ghInputs({ explicitAccountId: GH_A }) }, cwd: '/work',
  });
  assert.equal(fields.githubLaunchEnabled, true);
  assert.equal(fields.githubSelection.accountId, GH_A);
  assert.deepEqual(githubLaunchContext.githubPlanFingerprintFields(fields), { githubAccountId: GH_A, githubAccountRevision: 7 });
  const warm = await githubLaunchContext.resolveGithubLaunchPlanFields({
    spec: { githubLaunchEnabled: true, githubLaunchInputs: ghInputs() }, cwd: '/work', maintenanceOnly: true,
  });
  assert.equal(warm.githubLaunchInputs, null, 'a warm refresh carries no resolved inputs');
  assert.equal(warm.githubSelection, null, 'a warm refresh never selects an account');
  assert.deepEqual(githubLaunchContext.githubPlanFingerprintFields(warm), { githubAccountId: '', githubAccountRevision: '' });
  assert.deepEqual(githubLaunchContext.githubPlanFingerprintFields(), { githubAccountId: '', githubAccountRevision: '' });
});

test('the pin goes through the SAME captured inputs, and its failure never fails the create', async () => {
  const inputs = ghInputs();
  const plan = { githubLaunchEnabled: true, githubLaunchInputs: inputs, githubSelection: ghSelection() };
  const seen = [];
  const service = { pinSelection: async (args) => { seen.push(args); return { persisted: true }; } };
  const pinned = await githubLaunchContext.pinGithubPlanSelection({ service, sessionId: 's1', plan, inputs });
  assert.equal(pinned.persisted, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].inputs, inputs, 'the SAME captured inputs reach the compare-and-set');
  assert.equal(seen[0].selection.accountId, GH_A);

  // A superseding POST, an unreachable row and a thrown CAS all leave the create/restore untouched;
  // the failure is REPORTED as a fixed code and never silently swallowed.
  const reported = [];
  await githubLaunchContext.pinGithubPlanSelection({
    service: { pinSelection: async () => { const error = new Error('nope'); error.code = 'context_unavailable'; throw error; } },
    sessionId: 's1',
    plan,
    inputs,
    report: (event, detail) => reported.push({ event, detail }),
  });
  assert.deepEqual(reported, [{ event: 'github-account-pin-failed', detail: { code: 'context_unavailable' } }]);
  // A HOSTILE code is never echoed: the diagnostic carries an allowlisted fixed code only.
  const reportedHostile = [];
  await githubLaunchContext.pinGithubPlanSelection({
    service: { pinSelection: async () => { const error = new Error('x'); error.code = 'evil\tcode'; throw error; } },
    sessionId: 's1',
    plan,
    inputs,
    report: (event, detail) => reportedHostile.push({ event, detail }),
  });
  assert.deepEqual(reportedHostile, [{ event: 'github-account-pin-failed', detail: { code: 'context_unavailable' } }]);
  assert.deepEqual(
    await githubLaunchContext.pinGithubPlanSelection({ service, sessionId: 's1', plan: { githubSelection: null }, inputs }),
    { persisted: false, reason: 'no_selection' },
  );
});

// --- gen2 extraction (cohesive phases moved into lib/github-launch-context.js) -----------------
// The lead authorized extracting the resolver's ENTIRE final role-env guard, the launch-plan worker's
// identity phase, and the two orchestrators' GitHub install/pin gates into the owned module. Each new
// helper is driven here with explicit DI -- no real HOME, no native CLI, no child process, no module
// global (the round-1 mutable installer seam is gone; an installer is only ever an argument).
const nodeCrypto = require('node:crypto');
const nodePathDelimiter = require('node:path').delimiter;

test('gen2: applyLaunchRoleEnv keeps the binding for an owner and sandboxes it away for a non-owner', () => {
  const plan = { githubLaunchEnabled: true, githubLaunchInputs: ghInputs(), githubSelection: ghSelection() };
  const primaryEnv = { PATH: '/usr/bin', HOME: '/Users/x' };
  const returned = githubLaunchContext.applyLaunchRoleEnv({
    env: primaryEnv, plan, instanceRole: 'primary', ctmDataDir: '/Users/x/.memda/data',
  });
  assert.equal(returned, primaryEnv, 'the caller env object is mutated and returned in place');
  assert.equal(primaryEnv.MEMDA_GITHUB_ACCOUNT_ID, GH_A, 'an owner keeps the trusted binding');
  assert.equal(primaryEnv.CTM_GITHUB_IDENTITY_FILE, '/Users/x/.memda/data/instance-id.json');
  // A non-owner role: the SAME guard strips the binding, then the existing sandbox rebuild replaces
  // the env (SHIM-first PATH, managed plugin wrapper dropped; no managed selector survives).
  const { SHIM_DIR } = require('@memda/shared/sandbox-cli-env');
  const sandboxedEnv = {
    PATH: `/tmp/.claude/plugins/vendor-plugin/bin${nodePathDelimiter}/usr/bin`,
    HOME: '/Users/x',
    MEMDA_GITHUB_ACCOUNT_ID: GH_B,
  };
  githubLaunchContext.applyLaunchRoleEnv({ env: sandboxedEnv, plan, instanceRole: 'test' });
  assert.equal(sandboxedEnv.MEMDA_GITHUB_ACCOUNT_ID, undefined, 'a non-owner never sees the binding');
  assert.equal(String(sandboxedEnv.PATH).split(nodePathDelimiter)[0], SHIM_DIR, 'the existing SHIM-first rebuild ran');
  assert.ok(!String(sandboxedEnv.PATH).includes('/.claude/plugins/'), 'the plugin wrapper PATH entry is dropped');
});

test('gen2: buildLaunchPlanIdentity returns the account fields plus the EXACT 24-hex fingerprint', async () => {
  const identity = await githubLaunchContext.buildLaunchPlanIdentity({
    spec: { githubLaunchEnabled: true, githubLaunchInputs: ghInputs({ explicitAccountId: GH_A }) },
    cmd: 'claude',
    args: ['--resume'],
    cwd: '/work',
    intendedCwd: '/work',
    projectFile: null,
    projectModel: null,
    readinessGeneration: 5,
  });
  assert.equal(identity.githubFields.githubSelection.accountId, GH_A);
  const expected = nodeCrypto.createHash('sha256').update(JSON.stringify({
    cmd: 'claude',
    args: ['--resume'],
    cwd: '/work',
    intendedCwd: '/work',
    projectFile: null,
    projectModel: null,
    githubAccountId: GH_A,
    githubAccountRevision: 7,
    readinessGeneration: 5,
  })).digest('hex').slice(0, 24);
  assert.equal(identity.configFingerprint, expected, 'hash input + ORDER + 24-hex slice are unchanged');
  // A different account must not collide; a maintenance-only refresh carries no account at all.
  const other = await githubLaunchContext.buildLaunchPlanIdentity({
    spec: { githubLaunchEnabled: true, githubLaunchInputs: ghInputs({ explicitAccountId: GH_B }) },
    cmd: 'claude', args: ['--resume'], cwd: '/work', intendedCwd: '/work', readinessGeneration: 5,
  });
  assert.notEqual(other.configFingerprint, identity.configFingerprint);
  const warm = await githubLaunchContext.buildLaunchPlanIdentity({
    spec: { githubLaunchEnabled: true, githubLaunchInputs: ghInputs(), maintenanceOnly: true },
    cmd: 'claude', args: [], cwd: '/work', intendedCwd: '/work', readinessGeneration: 5,
  });
  assert.equal(warm.githubFields.githubSelection, null);
  assert.match(warm.configFingerprint, /^[0-9a-f]{24}$/);
});

test('gen2: installGithubLaunchersOrRefuse is a bool guard that contains a throwing refusal', async () => {
  const calls = [];
  assert.equal(
    await githubLaunchContext.installGithubLaunchersOrRefuse({ plan: { githubSelection: null }, refuse: () => calls.push('refused') }),
    true,
    'zero accounts install nothing and never refuse',
  );
  assert.deepEqual(calls, []);
  assert.equal(
    await githubLaunchContext.installGithubLaunchersOrRefuse({
      plan: { githubSelection: ghSelection() },
      installer: async () => { throw new Error('disk on fire'); },
      refuse: (code) => calls.push(code),
    }),
    false,
    'a failed install refuses the launch',
  );
  assert.deepEqual(calls, ['cli_missing']);
  assert.equal(
    await githubLaunchContext.installGithubLaunchersOrRefuse({
      plan: { githubSelection: ghSelection() },
      installer: async () => { throw new Error('nope'); },
      refuse: () => { throw new Error('the observer itself blew up'); },
    }),
    false,
    'a throwing refusal observer is contained: the guard still answers false, never throws',
  );
});

test('gen2: runGithubBeforeDeferredRestore installs then pins, and runs the injected refusal effects once', async () => {
  const effects = [];
  const pinned = [];
  const plan = { githubLaunchEnabled: true, githubLaunchInputs: ghInputs(), githubSelection: ghSelection() };
  const ok = await githubLaunchContext.runGithubBeforeDeferredRestore({
    plan,
    installer: async () => ({ ghBin: '/Users/x/.memda/bin/gh' }),
    service: { pinSelection: async (args) => { pinned.push(args); return { persisted: true }; } },
    sessionId: 's1',
    coordinator: { markFailed: () => effects.push('markFailed') },
    generation: 3,
    report: (event, detail) => effects.push(`${event}:${detail.code}`),
    setStarting: () => effects.push('setStarting'),
    releaseBudget: () => effects.push('releaseBudget'),
  });
  assert.equal(ok, true);
  assert.equal(pinned.length, 1, 'a successful install pins through the SAME captured inputs');
  assert.deepEqual(effects, [], 'no refusal effects on success');
  // Failure: every injected effect runs exactly once and the pin is NEVER reached.
  const failEffects = [];
  const failPinned = [];
  const refused = await githubLaunchContext.runGithubBeforeDeferredRestore({
    plan,
    installer: async () => { throw new Error('nope'); },
    service: { pinSelection: async (args) => { failPinned.push(args); return { persisted: true }; } },
    sessionId: 's1',
    coordinator: { markFailed: (...args) => failEffects.push(['markFailed', ...args]) },
    generation: 3,
    report: (event, detail) => failEffects.push([event, detail.code]),
    setStarting: () => failEffects.push(['setStarting']),
    releaseBudget: () => failEffects.push(['releaseBudget']),
  });
  assert.equal(refused, false);
  assert.deepEqual(failPinned, [], 'a refused install never pins');
  assert.deepEqual(failEffects, [
    ['github-launcher-install-failed', 'cli_missing'],
    ['markFailed', 's1', 3, 'github_launcher_install_failed', plan],
    ['setStarting'],
    ['releaseBudget'],
  ]);
  // A pin FAILURE does not fail the restore (it is reported, not thrown).
  const pinReported = [];
  assert.equal(await githubLaunchContext.runGithubBeforeDeferredRestore({
    plan,
    installer: async () => ({ ghBin: '/Users/x/.memda/bin/gh' }),
    service: { pinSelection: async () => { const error = new Error('x'); error.code = 'context_unavailable'; throw error; } },
    sessionId: 's1',
    report: (event, detail) => pinReported.push([event, detail.code]),
  }), true);
  assert.deepEqual(pinReported, [['github-account-pin-failed', 'context_unavailable']]);
});

test('gen2: a throwing pin observer is contained (never-throws contract)', async () => {
  const plan = { githubLaunchEnabled: true, githubLaunchInputs: ghInputs(), githubSelection: ghSelection() };
  const result = await githubLaunchContext.pinGithubPlanSelection({
    service: { pinSelection: async () => { const error = new Error('x'); error.code = 'context_unavailable'; throw error; } },
    sessionId: 's1',
    plan,
    report: () => { throw new Error('observer blew up'); },
  });
  assert.deepEqual(result, { persisted: false, reason: 'error' }, 'the observer throw never escapes the helper');
});

test('gen3: finalizeGithubLaunch pins, then marks live, then returns the created session in order', async () => {
  const plan = { githubLaunchEnabled: true, githubLaunchInputs: ghInputs(), githubSelection: ghSelection() };
  const order = [];
  const created = { id: 'sess-1', type: 'claude' };
  // The pin is HELD open: the callback must not run while the compare-and-set is still in flight, so
  // the ordering is proved by a barrier (the pin really started) and the promise's own resolution,
  // never by a delay.
  let releasePin;
  const pinHeld = new Promise((resolve) => { releasePin = resolve; });
  let pinStarted;
  const pinStartedBarrier = new Promise((resolve) => { pinStarted = resolve; });
  const markLiveCalls = [];
  const finalizing = githubLaunchContext.finalizeGithubLaunch({
    service: {
      pinSelection: async (args) => {
        order.push(['pin', args.sessionId, args.selection.accountId]);
        pinStarted();
        await pinHeld;
        order.push(['pin-completed', args.sessionId, args.selection.accountId]);
        return { persisted: true };
      },
    },
    sessionId: 'sess-1',
    plan,
    report: (event, detail) => order.push([event, detail.code]),
    // Exactly the site's own shape: a ZERO-argument callback that closes over the captured identity
    // the caller owns (session id, generation, plan), so a callback that cannot see them cannot pass.
    markLive: () => { order.push(['markLive']); markLiveCalls.push(['sess-1', 4, plan]); },
    created,
  });
  await pinStartedBarrier;
  assert.deepEqual(order, [['pin', 'sess-1', GH_A]], 'the callback has not run before the pin resolves');
  assert.deepEqual(markLiveCalls, [], 'no markLive while the pin is still in flight');
  releasePin();
  assert.equal(await finalizing, created, 'the created session is returned unchanged');
  assert.deepEqual(order, [
    ['pin', 'sess-1', GH_A],
    ['pin-completed', 'sess-1', GH_A],
    ['markLive'],
  ], 'exactly the pin resolving and then the callback');
  assert.deepEqual(markLiveCalls, [['sess-1', 4, plan]], 'the callback ran exactly once, with the captured session id, generation and plan');
  assert.equal(markLiveCalls[0][2], plan, 'the very plan object the caller captured, not a copy');
});

test('gen3: finalizeGithubLaunch returns null for a null created session and skips an absent callback', async () => {
  const plan = { githubLaunchEnabled: true, githubLaunchInputs: ghInputs(), githubSelection: ghSelection() };
  const order = [];
  const result = await githubLaunchContext.finalizeGithubLaunch({
    service: { pinSelection: async () => { order.push('pin'); return { persisted: true }; } },
    sessionId: 'sess-2',
    plan,
    markLive: null,
    created: null,
  });
  assert.equal(result, null);
  assert.deepEqual(order, ['pin'], 'an absent callback is a no-op, not a throw');
  // A truthy non-function value is skipped by the same `typeof` guard, and a created session still
  // comes back: the guard is a function test, never a truthiness test.
  const nonFunctionCallback = { markLive: () => { throw new Error('a non-function callback must never run'); } };
  const returned = await githubLaunchContext.finalizeGithubLaunch({
    service: { pinSelection: async () => ({ persisted: true }) },
    sessionId: 'sess-2',
    plan,
    markLive: nonFunctionCallback,
    created: { id: 'sess-2' },
  });
  assert.deepEqual(returned, { id: 'sess-2' }, 'a truthy non-function callback is skipped, not invoked');
});

test('gen3: markDeferredRestoreSpawning claims the generation and reports true', async () => {
  const order = [];
  // Synchronous on purpose: this guard replaces a synchronous markSpawning -> next-phase boundary,
  // so a Promise-returning regression must fail here. Assert the RAW boolean, never `await` it.
  const ok = githubLaunchContext.markDeferredRestoreSpawning({
    coordinator: { markSpawning: (sessionId, generation, plan) => { order.push(['markSpawning', sessionId, generation, plan]); return true; } },
    sessionId: 'sess-3',
    generation: 5,
    plan: { generation: 5 },
    releaseBudget: () => order.push('releaseBudget'),
    setStarting: (reason) => order.push(['setStarting', reason]),
  });
  assert.equal(typeof ok, 'boolean', 'no async/microtask yield: the guard returns a plain boolean');
  assert.equal(ok, true);
  assert.deepEqual(order, [['markSpawning', 'sess-3', 5, { generation: 5 }]], 'a granted claim has no side effects');
});

test('gen3: markDeferredRestoreSpawning releases the budget then flips the latch on refusal', async () => {
  const order = [];
  const ok = githubLaunchContext.markDeferredRestoreSpawning({
    coordinator: { markSpawning: () => { order.push('markSpawning'); return false; } },
    sessionId: 'sess-4',
    generation: 6,
    plan: { generation: 6 },
    releaseBudget: () => order.push('releaseBudget'),
    setStarting: (reason) => order.push(['setStarting', reason]),
  });
  assert.equal(typeof ok, 'boolean', 'no async/microtask yield: the guard returns a plain boolean');
  assert.equal(ok, false);
  assert.deepEqual(order, ['markSpawning', 'releaseBudget', ['setStarting', 'LaunchPlanNotSpawning']],
    'the budget is released BEFORE the restore latch is flipped, with the fixed reason');
});

test('gen4: the REAL default installer resolves the shipped agent github modules from the repo root', async () => {
  // Drives the production default: NO installer stub and NO sourceRoot override, so the module dir
  // is whatever DEFAULT_SOURCE_ROOT + install.js#resolveModuleDir actually produce. Everything is
  // rooted under a temp dir (MEMDA_INSTALL_ROOT + HOME), the pinned node is the real process.execPath,
  // and neither wrapper is ever executed -- this is a byte/permission assertion only.
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ctm-gh-install-'));
  try {
    const installRoot = path.join(tmp, 'installroot');
    const result = await githubLaunchContext.ensureOwnedGithubLaunchers({
      selection: ghSelection(),
      env: { HOME: tmp, MEMDA_INSTALL_ROOT: installRoot },
      nodePath: process.execPath,
    });
    const binDir = resolveGithubPaths({ env: { HOME: tmp, MEMDA_INSTALL_ROOT: installRoot } }).binDir;
    assert.equal(result.ghBin, path.join(binDir, 'gh'));
    assert.equal(result.credentialHelper, path.join(binDir, 'ctm-gh-credential'));
    // The module dir is the ACTUAL shipped package, read from the installer the PRODUCTION path
    // already loaded: lib/github-launch-context.js statically requires ../../agent/github/install.js
    // inside its default installer, so the call above put that exact module in require.cache and this
    // test spells no cross-project specifier (and no computed require) of its own. The agent project
    // directory itself still comes from the repo's own resolver.
    const agentDirAbs = resolveAgentDir(__dirname);
    const agentDir = path.relative(resolveRepoRoot(__dirname), agentDirAbs).split(path.sep).join('/');
    const installerPath = path.join(agentDirAbs, 'github', 'install.js');
    const loadedInstaller = require.cache[installerPath];
    assert.ok(loadedInstaller, `the production installer is already loaded from ${installerPath}`);
    assert.equal(loadedInstaller.filename, installerPath, 'the loaded installer is the shipped module the launch path requires');
    const moduleDir = path.dirname(loadedInstaller.filename);
    assert.ok(moduleDir.endsWith(path.join(agentDir, 'github')), `module dir is the shipped agent github dir (${moduleDir})`);
    assert.ok(!moduleDir.includes(path.join(agentDir, agentDir)), 'the repo root never doubles the agent project segment');
    const ghText = await fsp.readFile(result.ghBin, 'utf8');
    const helperText = await fsp.readFile(result.credentialHelper, 'utf8');
    assert.ok(ghText.includes(path.join(moduleDir, 'gh-launcher.js')), `gh wrapper execs ${path.join(moduleDir, 'gh-launcher.js')}`);
    assert.ok(helperText.includes(path.join(moduleDir, 'credential-helper.js')), 'helper wrapper execs the shipped credential-helper.js');
    assert.ok(ghText.includes(process.execPath), 'the wrapper pins the real node binary');
    // The same project directory twice in one path IS the resolveModuleDir regression, so the
    // negative is proved against the resolver's own spelling.
    const doubledAgentDir = path.posix.join('/', agentDir, agentDir);
    assert.equal(ghText.split(doubledAgentDir).length, 1, `no doubled ${doubledAgentDir} segment in the gh wrapper`);
    assert.equal(helperText.split(doubledAgentDir).length, 1, `no doubled ${doubledAgentDir} segment in the helper wrapper`);
    assert.equal(ghText.split('gh-launcher.js').length, 2, 'the shipped module is referenced exactly once');
    assert.equal((await fsp.stat(result.ghBin)).mode & 0o777, 0o755, 'the gh wrapper is 0755');
    assert.equal((await fsp.stat(result.credentialHelper)).mode & 0o777, 0o755, 'the helper wrapper is 0755');
    assert.equal((await fsp.stat(installRoot)).mode & 0o777, 0o700, 'the owned root is 0700');
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});
