'use strict';
const S = require('../state');
const assertNo = require('../parts/01-assert-no');
const assert = require('node:assert/strict');
const FORBIDDEN_ENV_KEY_RE = /(ANTHROPIC|OPENAI|VLLM|PORTKEY)_API_KEY|x-portkey/i;
const TOKEN_RE = /^ctmw_[0-9a-f]{32}$/;



// The env a delegated worker spawn would actually hand to
// _spawnSessionPty must contain no key matching
// /(ANTHROPIC|OPENAI|VLLM|PORTKEY)_API_KEY|ANTHROPIC_AUTH_TOKEN|x-portkey/i (except the one
// ctmw_ token itself), exactly one ctmw_ token, and a loopback base URL -- for both Claude
// and Codex, and even when a hostile `.ctm.json` / inherited process.env tries to inject a
// real key.

{ const __split_t = require('node:test'); S.test = __split_t.test; S.before = __split_t.before; S.after = __split_t.after; }


{ const __split_t = require('../../../lib/create/resolve-launch-params'); S.resolveCreateLaunchParams = __split_t.resolveCreateLaunchParams; S.resolveWorkerLaunchParams = __split_t.resolveWorkerLaunchParams; }
{ const __split_t = require('../../../lib/sanitize-anthropic-auth'); S.sanitizeAnthropicAuth = __split_t.sanitizeAnthropicAuth; }
{ const __split_t = require('../../../lib/sanitize-openai-auth'); S.sanitizeOpenAiAuth = __split_t.sanitizeOpenAiAuth; }
{ const __split_t = require('../../../lib/project-config'); S.sanitizeWorkerEnv = __split_t.sanitizeWorkerEnv; }
{ const __split_t = require('../../../lib/agent-presets'); S.sanitizeInheritedAgentEnv = __split_t.sanitizeInheritedAgentEnv; S.WORKER_STRIPPED_TOKEN_KEYS = __split_t.WORKER_STRIPPED_TOKEN_KEYS; S.WORKER_STRIPPED_CTM_API_KEYS = __split_t.WORKER_STRIPPED_CTM_API_KEYS; }
{ const __split_t = require('../../../lib/runtime-goal-api'); S.RUNTIME_GOAL_TOKEN_ENV_KEYS = __split_t.RUNTIME_GOAL_TOKEN_ENV_KEYS; }

// Mirrors the grep-gate shape exactly.



// The runtime API accepts the goal bearer under every alias in RUNTIME_GOAL_TOKEN_ENV_KEYS
// plus MEMDA_API_TOKEN (server.js:5868-5873's fallback, exported into process.env via
// serverConfig.override) -- a worker's env may hold NONE of them. The matrix below proves the
// strip against a poisoned inherited env (set in before(), restored in after()), never against
// an empty object where absence would be vacuous.
S.WORKER_TOKEN_KEYS = ['MEMDA_CTM_TOKEN', 'MEMDA_API_TOKEN', 'CTM_TOKEN', 'CTM_API_TOKEN'];

S.poisonedProcessEnvBackup = null;

S.before(() => {
  S.poisonedProcessEnvBackup = {};
  for (const key of S.WORKER_TOKEN_KEYS) {
    S.poisonedProcessEnvBackup[key] = process.env[key];
    process.env[key] = `poisoned-${key}`;
  }
});

S.after(() => {
  if (!S.poisonedProcessEnvBackup) return;
  for (const key of S.WORKER_TOKEN_KEYS) {
    const prior = S.poisonedProcessEnvBackup[key];
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
  S.poisonedProcessEnvBackup = null;
});

S.test('Claude worker: env has exactly one ctmw_ token, loopback base URL, no forbidden keys (non-builtin alias)', () => {
  const token = assertNo.fakeToken();
  const launch = S.resolveWorkerLaunchParams({
    agent: 'claude', alias: 'test-route', model: 'claude-sonnet-5', token, proxyPort: 3459,
    briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
  });
  const env = assertNo.buildSpawnEnv({
    cmd: launch.cmd,
    launchEnv: launch.env,
    inheritedEnv: {
      ANTHROPIC_API_KEY: 'sk-ant-' + 'real-inherited',
      OPENAI_API_KEY: 'sk-real-openai',
      PATH: '/usr/bin',
    },
  });
  const tokenValues = Object.values(env).filter((v) => typeof v === 'string' && TOKEN_RE.test(v));
  assert.equal(tokenValues.length, 1);
  assert.equal(tokenValues[0], token);
  assert.match(env.ANTHROPIC_BASE_URL, /^http:\/\/127\.0\.0\.1:3459\/r\//);
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'claude-sonnet-5');
  for (const key of Object.keys(env)) {
    assert.doesNotMatch(key, FORBIDDEN_ENV_KEY_RE, `forbidden key survived: ${key}`);
  }
});

// The built-in anthropic-oauth
// alias must launch the worker with the CLI's own auth -- no ANTHROPIC_BASE_URL/
// ANTHROPIC_AUTH_TOKEN at all -- instead of pointing at the proxy's broken keychain
// passthrough (oauth-proxy.js's "Claude Code-credentials" item carries no access token
// on current Claude Code).
S.test('Claude worker on the built-in anthropic-oauth alias: no ANTHROPIC_BASE_URL/AUTH_TOKEN, no proxy token in env', () => {
  const token = assertNo.fakeToken();
  const launch = S.resolveWorkerLaunchParams({
    agent: 'claude', alias: 'anthropic-oauth', model: 'claude-sonnet-5', token, proxyPort: 3459,
    briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
  });
  assert.equal(launch.env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(launch.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(launch.env.ANTHROPIC_MODEL, 'claude-sonnet-5');
  // Note (scope): the grep-gate's blanket FORBIDDEN_ENV_KEY_RE guarantee is about a
  // worker routed THROUGH the proxy (the only shape sanitizeAnthropicAuth's
  // _isWorkerSpawn() can positively detect, by the ANTHROPIC_AUTH_TOKEN/BASE_URL pair or
  // CTM_WORKER_TOKEN). This alias deliberately carries neither marker (that's the whole
  // point of Fix 1) -- it now authenticates exactly like the user's own interactive
  // `claude` session, so it is held to that SAME bar, not the worker-specific one: a
  // real ANTHROPIC_API_KEY must still never override the intended auth path (sanitize-
  // anthropic-auth.js's unconditional claude-cmd strip, asserted below), but a
  // cross-provider key like OPENAI_API_KEY surviving here is no more a regression than
  // it is for any other ordinary `claude` session CTM spawns.
  const env = assertNo.buildSpawnEnv({
    cmd: launch.cmd,
    launchEnv: launch.env,
    inheritedEnv: {
      ANTHROPIC_API_KEY: 'sk-ant-' + 'real-inherited',
      PATH: '/usr/bin',
    },
  });
  const tokenValues = Object.values(env).filter((v) => typeof v === 'string' && TOKEN_RE.test(v));
  assert.equal(tokenValues.length, 0, 'the minted worker token must never reach a built-in-alias worker\'s env');
  assert.equal(env.ANTHROPIC_API_KEY, undefined, 'claude falls back to its own keychain auth, never an inherited env key');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
});

S.test('Codex worker: env has exactly one CTM_WORKER_TOKEN (ctmw_ shaped), no forbidden keys', () => {
  const token = assertNo.fakeToken();
  const launch = S.resolveWorkerLaunchParams({
    agent: 'codex', alias: 'test-route', model: 'gpt-5', token, proxyPort: 3459,
    briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
  });
  const env = assertNo.buildSpawnEnv({
    cmd: launch.cmd,
    launchEnv: launch.env,
    inheritedEnv: {
      OPENAI_API_KEY: 'sk-real-openai-inherited',
      VLLM_API_KEY: 'vllm-real-key',
      PORTKEY_API_KEY: 'pk-real',
    },
  });
  assert.match(env.CTM_WORKER_TOKEN, TOKEN_RE);
  assert.equal(env.CTM_WORKER_TOKEN, token);
  const tokenValues = Object.values(env).filter((v) => typeof v === 'string' && TOKEN_RE.test(v));
  assert.equal(tokenValues.length, 1);
  for (const key of Object.keys(env)) {
    assert.doesNotMatch(key, FORBIDDEN_ENV_KEY_RE, `forbidden key survived: ${key}`);
  }
});

S.test('a .ctm.json env that injects ANTHROPIC_API_KEY is dropped for a worker on a non-builtin alias', () => {
  const token = assertNo.fakeToken();
  const launch = S.resolveWorkerLaunchParams({
    agent: 'claude', alias: 'test-route', model: 'claude-sonnet-5', token, proxyPort: 3459,
    briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
  });
  const env = assertNo.buildSpawnEnv({
    cmd: launch.cmd,
    launchEnv: launch.env,
    ctmJsonEnv: { ANTHROPIC_API_KEY: 'sk-ant-from-ctm-json', CUSTOM_VAR: 'kept' },
  });
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.CUSTOM_VAR, 'kept');
  assert.match(env.ANTHROPIC_AUTH_TOKEN, TOKEN_RE);
});

// The same .ctm.json-injection guard, but on the built-in alias, where
// there is no ANTHROPIC_AUTH_TOKEN at all to fall back on -- the stray ANTHROPIC_API_KEY
// must still be dropped rather than becoming the worker's only credential.
S.test('a .ctm.json env that injects ANTHROPIC_API_KEY is dropped for a worker spawn on the built-in alias too', () => {
  const token = assertNo.fakeToken();
  const launch = S.resolveWorkerLaunchParams({
    agent: 'claude', alias: 'anthropic-oauth', model: 'claude-sonnet-5', token, proxyPort: 3459,
    briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
  });
  const env = assertNo.buildSpawnEnv({
    cmd: launch.cmd,
    launchEnv: launch.env,
    ctmJsonEnv: { ANTHROPIC_API_KEY: 'sk-ant-from-ctm-json', CUSTOM_VAR: 'kept' },
  });
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.CUSTOM_VAR, 'kept');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
});

S.test('resolveWorkerLaunchParams throws on missing required fields', () => {
  assert.throws(() => S.resolveWorkerLaunchParams({ agent: 'shell' }), TypeError);
  assert.throws(() => S.resolveWorkerLaunchParams({ agent: 'claude', token: assertNo.fakeToken(), proxyPort: 3459 }), TypeError);
  assert.throws(() => S.resolveWorkerLaunchParams({ agent: 'claude', alias: 'a', proxyPort: 3459 }), TypeError);
  assert.throws(() => S.resolveWorkerLaunchParams({ agent: 'claude', alias: 'a', token: assertNo.fakeToken() }), TypeError);
});

S.test('worker agent marker covers both providers and profiles, and inherited markers are cleared', () => {
  for (const agent of ['claude', 'codex']) {
    for (const workerProfile of ['legacy', 'implementation']) {
      const launch = S.resolveWorkerLaunchParams({
        agent, workerProfile, alias: 'test-route', model: agent === 'codex' ? 'gpt-5' : 'claude-sonnet-5',
        token: assertNo.fakeToken(), proxyPort: 3459, briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
      });
      assert.equal(launch.env.CTM_WORKER_AGENT, agent);
    }
  }
  const inherited = { CTM_WORKER_AGENT: 'claude', CTM_WORKER_TOKEN: assertNo.fakeToken(), PATH: '/usr/bin' };
  assert.equal(S.sanitizeInheritedAgentEnv(inherited), inherited);
  assert.equal(inherited.CTM_WORKER_AGENT, undefined);
  assert.equal(inherited.CTM_WORKER_TOKEN, assertNo.fakeToken());
  for (const [marker, expected] of [['claude', 'claude'], ['codex', 'codex'], ['other', undefined], [undefined, undefined]]) {
    const env = { CTM_WORKER_AGENT: 'inherited', PATH: '/usr/bin' };
    S.sanitizeInheritedAgentEnv(env, marker);
    assert.equal(env.CTM_WORKER_AGENT, expected);
  }
});

S.test('create launch preserves only the explicitly supplied worker marker after inherited-env cleanup', () => {
  const base = (env) => ({
    msg: { title: '', label: '', cmd: 'sh', args: [], cwd: '/tmp/proj', env },
    ws: null, id: '5e55efc0-5e55-4359-83af-25bacb2127fb', preparedLaunchPlan: {},
    serverConfig: { SHELL: '/bin/sh', HOME: '/tmp' }, cwd: '/tmp/proj', PORT: 3456,
    codexResumeCwdGuardEnabled: false, nativeAgentModelArgsEnabled: false,
    nativeModelArgsTraceEnabled: false, codexSandboxFlagEnabled: false,
    approvalHookSandboxFlagEnabled: false, wsSend: () => {}, detachOwnerMutation: () => {},
    recordCodexResumeCwdMismatch: () => {}, withCodexResumeCd: (args) => args,
    isResumeLaunchFn: () => false, prependMemdaBinToSessionPath: () => {},
    executionLocalityEnv: () => ({}), recordSessionDiagnostic: () => {},
  });
  assert.equal(S.resolveCreateLaunchParams(base({ CTM_WORKER_AGENT: 'claude' })).env.CTM_WORKER_AGENT, 'claude');
  assert.equal(S.resolveCreateLaunchParams(base({ CTM_WORKER_AGENT: 'codex' })).env.CTM_WORKER_AGENT, 'codex');
  assert.equal(S.resolveCreateLaunchParams(base({ CTM_WORKER_AGENT: 'invalid' })).env.CTM_WORKER_AGENT, undefined);
  assert.equal(S.resolveCreateLaunchParams(base({})).env.CTM_WORKER_AGENT, undefined);
});

S.test('Claude args never contain --bare', () => {
  const launch = S.resolveWorkerLaunchParams({
    agent: 'claude', alias: 'anthropic-oauth', model: 'claude-sonnet-5', token: assertNo.fakeToken(), proxyPort: 3459,
    briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
  });
  assert.ok(!launch.args.includes('--bare'));
  assert.ok(launch.args.includes('-p'));
  assert.ok(launch.args.includes('acceptEdits'));
  assert.ok(launch.args.includes('--verbose'), '--verbose must be present so CLAUDE.md/hooks/skills apply');
});

// The Codex worker arg list always carries
// `-c allow_symlinked_codex_home=true` (harmless when ~/.codex is not a symlink; matches the
// verified launcher for when it is -- the actual refusal lives in delegate-worker.js's
// pre-spawn check, this is belt-and-suspenders on the spawned command itself).
S.test('Codex args include -c allow_symlinked_codex_home=true', () => {
  const launch = S.resolveWorkerLaunchParams({
    agent: 'codex', alias: 'anthropic-oauth', model: 'gpt-5', token: 'ctmw_' + '9'.repeat(32), proxyPort: 3459,
    briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
  });
  const idx = launch.args.indexOf('allow_symlinked_codex_home=true');
  assert.ok(idx > 0, launch.args.join(' '));
  assert.equal(launch.args[idx - 1], '-c');
});

S.test('buildWorkerRoleArgs creates a top-level inherited-model role with the deny list and the canonical report path', () => {
  const { buildWorkerRoleArgs } = require('../../../lib/create/worker-role-profile');
  const { WORKER_DENIED_TOOLS } = require('../../../lib/session-create/worker-launch-sandbox');
  const reportPath = '/tmp/worker "one"/final.md';
  const allowedTools = ['Read', 'Edit', 'Bash(npm test:*)', 'Read(./src/**)', 'Agent', 'Task', 'TaskOutput', 'memda_delegate_implementation', 'memda_resume_worker', 'mcp__helper__review_pr'];
  const args = buildWorkerRoleArgs({
    allowedTools,
    reportPath,
  });
  const agentsIndex = args.indexOf('--agents');
  assert.ok(agentsIndex >= 0);
  assert.deepEqual(args.slice(agentsIndex + 2), ['--agent', 'ctm-implementation-worker']);
  const definitions = JSON.parse(args[agentsIndex + 1]);
  assert.deepEqual(Object.keys(definitions), ['ctm-implementation-worker']);
  const worker = definitions['ctm-implementation-worker'];
  assert.equal(worker.model, 'inherit', 'the selected provider model is inherited');
  // The role no
  // longer pins a `tools` allowlist. Omitting the key inherits the native subagent tool set;
  // disallowedTools removes nesting from that inherited set.
  assert.ok(!Object.hasOwn(worker, 'tools'), 'no tools allowlist: the role inherits the native subagent set');
  assert.deepEqual(worker.disallowedTools, [...WORKER_DENIED_TOOLS]);
  assert.deepEqual(allowedTools.slice(0, 4), ['Read', 'Edit', 'Bash(npm test:*)', 'Read(./src/**)'], 'permission scopes remain available to launch --allowedTools');
  assert.match(worker.prompt, /implement/i);
  assert.match(worker.prompt, /inspect and verify the implementation/i);
  assert.match(worker.prompt, /do not spawn agents or reviewers/i);
  assert.match(worker.prompt, /do not spawn agents or reviewers, or claim final review sign-off/i);
  assert.doesNotMatch(worker.prompt, /do not (?:perform|request) a review/i);
  // The
  // role prompt is a per-PROFILE constant. It used to interpolate `reportPath`, so no two workers
  // shared the cached system prefix; it now names the path's ROLE instead, and the report path reaches
  // the worker through the FIRST user message (buildWorkerPrompt) -- asserted below.
  assert.match(worker.prompt, /When finished, write the final result report to the report path your task message names\./);
  assert.equal(worker.prompt.includes(reportPath), false, 'the role prompt carries no per-worker path');
  assert.equal(/(?:^|\s)\//.test(worker.prompt), false, 'the role prompt carries no absolute path');
  const { buildWorkerPrompt } = require('../../../lib/create/resolve-launch-params');
  assert.ok(buildWorkerPrompt({ briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath }).includes(reportPath), 'the first user message still names the report path');
  assert.ok(!Object.hasOwn(worker, 'provider'));
  assert.ok(!Object.hasOwn(worker, 'auth'));
  assert.ok(!Object.hasOwn(worker, 'base_url'));
});

// Dropped the "at least one tool available to the worker role" check: with the native
// tool set inherited, an allowedTools list that filters to nothing no longer means the role
// has no tools. The two remaining input guards (array of strings, absolute report path) hold.
S.test('buildWorkerRoleArgs no longer rejects a nestable-only tool list (the check was removed); its two input guards remain', () => {
  const { buildWorkerRoleArgs } = require('../../../lib/create/worker-role-profile');
  assert.doesNotThrow(
    () => buildWorkerRoleArgs({ allowedTools: ['Agent', 'Task', 'memda_resume_worker', 'mcp__helper__review_pr'], reportPath: '/tmp/report.md' }),
  );
  assert.throws(
    () => buildWorkerRoleArgs({ allowedTools: 'Read', reportPath: '/tmp/report.md' }),
    /allowedTools must be an array of tool names/,
  );
  assert.throws(
    () => buildWorkerRoleArgs({ allowedTools: ['Read'], reportPath: 'relative/report.md' }),
    /reportPath must be an absolute path/,
  );
});

S.test('project config keeps a positive worker.retainMs and drops a non-positive or non-numeric one', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { findProjectConfig } = require('../../../lib/project-config');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wle-retainms-'));
  try {
    for (const [value, expected] of [[120000, 120000], [1500.9, 1500], [0, undefined], ['5', undefined]]) {
      fs.writeFileSync(path.join(dir, '.ctm.json'), JSON.stringify({ worker: { retainMs: value, maxTurns: 7 } }));
      assert.equal(findProjectConfig(dir).data.worker.retainMs, expected);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
// ---- Authority matrix:
// every combination of profile × agent × mcpServers × settingSources ×
// allowedTools = 2×2×2×2×2 = 32 non-posture cases. Each case asserts
//   - a Claude worker's argv ALWAYS carries `--disallowedTools` followed by the exact
//     WORKER_DENIED_TOOLS string, whatever allowedTools / mcpServers / settingSources say
//     (even when allowedTools itself contains 'Agent' -- deny wins over allow in Claude Code);
//   - a Claude worker's argv carries exactly ONE `--settings` (resolveCreateLaunchParams
//     never injects the CTM approval hook into a command line that already has --settings);
//   - a Codex worker's argv ALWAYS carries `--disable multi_agent --disable multi_agent_v2`
//     (next to the existing `--disable apps`).
//   - neither agent's launch env ever carries MEMDA_CTM_TOKEN (a worker must not hold
//     the CTM runtime API token an interactive session inherits from the server process).
{ const __split_t = require('../../../lib/session-create/worker-launch-sandbox'); S.WORKER_DENIED_TOOLS = __split_t.WORKER_DENIED_TOOLS; }
S.DENIED_TOOLS_ARG = S.WORKER_DENIED_TOOLS.join(' ');
// Caller door:
// a worker cannot wait as its own lead's waiter either -- memda_worker_wait
// joins the deny list, so every Claude worker's --disallowedTools (asserted by the matrix below
// via DENIED_TOOLS_ARG) carries it. memda_worker_status stays allowed (read-only, no consumption).
assert.ok(S.WORKER_DENIED_TOOLS.includes('mcp__memda__memda_worker_wait'),
  '(caller door): memda_worker_wait is in WORKER_DENIED_TOOLS');
assert.ok(!S.WORKER_DENIED_TOOLS.includes('mcp__memda__memda_worker_status'),
  '(caller door): memda_worker_status stays allowed');

S.test('authority matrix: every profile × agent × mcpServers × settingSources × allowedTools case is confined (32 cases)', () => {
  const cases = assertNo.matrixCases();
  assert.equal(cases.length, 32, 'the matrix is 2×2×2×2×2 = 32 cases');
  for (const { workerProfile, agent, mcpServers, settingSources, allowedTools } of cases) {
    const label = `profile=${workerProfile} agent=${agent} mcp=${Object.keys(mcpServers).join(',') || 'none'} `
      + `sources=${settingSources.join(',')} tools=${allowedTools ? allowedTools.join(',') : 'default'}`;
    const launch = S.resolveWorkerLaunchParams({
      agent, workerProfile, alias: 'matrix-route', model: agent === 'codex' ? 'gpt-5' : 'claude-sonnet-5',
      token: assertNo.fakeToken(), proxyPort: 3459,
      briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
      mcpServers, settingSources, allowedTools, cleanupPeriodDays: 99999,
    });
    assert.equal(launch.env.MEMDA_CTM_TOKEN, undefined, label);
    // The launch env carries none of the four names, AND the full spawn env
    // (inherited process.env -- poisoned with all four names in before() -- + the launch env,
    // the same { ...process.env, ...msg.env } spread resolveCreateLaunchParams:316 performs)
    // strips all four through sanitizeInheritedAgentEnv's worker branch. The strip runs on the
    // SAME input the real spawn pipeline would see, so this cannot pass vacuously.
    assertNo.assertNoRuntimeTokenAlias(launch.env, label);
    const spawnEnv = assertNo.buildSpawnEnv({ cmd: launch.cmd, launchEnv: launch.env, inheritedEnv: process.env });
    S.sanitizeInheritedAgentEnv(spawnEnv, launch.env.CTM_WORKER_AGENT);
    assertNo.assertNoRuntimeTokenAlias(spawnEnv, label);
    if (agent === 'claude') {
      const denyAt = launch.args.indexOf('--disallowedTools');
      assert.ok(denyAt >= 0, `${label}: --disallowedTools must appear`);
      assert.equal(launch.args[denyAt + 1], S.DENIED_TOOLS_ARG, `${label}: deny list is the exact WORKER_DENIED_TOOLS string`);
      assert.equal(launch.args.filter((a) => a === '--disallowedTools').length, 1, `${label}: the deny appears exactly once`);
      const settingsCount = launch.args.filter((a) => a === '--settings').length;
      assert.equal(settingsCount, 1, `${label}: exactly one --settings`);
      if (settingsCount === 1) {
        const settings = JSON.parse(launch.args[launch.args.indexOf('--settings') + 1]);
        // Sources that omit `user` still carry the user's cleanupPeriodDays; sources
        // with `user` read it from the user settings themselves, so the key is absent.
        assert.equal(settings.cleanupPeriodDays, settingSources.includes('user') ? undefined : 99999, `${label}`);
      }
    } else {
      // The multi_agent deny pairs, next to the existing --disable apps.
      for (const feature of ['multi_agent', 'multi_agent_v2']) {
        const at = launch.args.indexOf('--disable');
        let found = false;
        for (let i = 0; i < launch.args.length - 1; i += 1) {
          if (launch.args[i] === '--disable' && launch.args[i + 1] === feature) found = true;
        }
        assert.ok(found, `${label}: --disable ${feature} must appear`);
        assert.ok(at >= 0 && launch.args[at + 1] === 'apps', `${label}: --disable apps stays`);
      }
    }
  }
});

// Every name the runtime API accepts as its bearer (RUNTIME_GOAL_TOKEN_ENV_KEYS)
// is in the worker strip list (WORKER_STRIPPED_TOKEN_KEYS), and MEMDA_API_TOKEN -- the
// fallback server.js:5868-5873 exports into process.env, so the name the runtime API
// indirectly accepts too -- is in the strip list. An alias added to resolveRuntimeGoalToken
// without the strip list fails here.
S.test('every runtime-goal token env alias is in the worker strip list', () => {
  assert.ok(Array.isArray(S.RUNTIME_GOAL_TOKEN_ENV_KEYS), 'runtime-goal-api exports the accepted env-name list');
  assert.ok(Array.isArray(S.WORKER_STRIPPED_TOKEN_KEYS), 'agent-presets exports the worker strip list');
  for (const key of S.RUNTIME_GOAL_TOKEN_ENV_KEYS) {
    assert.ok(S.WORKER_STRIPPED_TOKEN_KEYS.includes(key),
      `runtime token alias ${key} is accepted by resolveRuntimeGoalToken but not stripped from workers`);
  }
  assert.ok(S.WORKER_STRIPPED_TOKEN_KEYS.includes('MEMDA_API_TOKEN'),
    'MEMDA_API_TOKEN (the runtime token fallback server.js exports into process.env) must be stripped from workers');
});

// The CTM runtime API token and EVERY alias the runtime API accepts as its
// bearer (resolveRuntimeGoalToken's RUNTIME_GOAL_TOKEN_ENV_KEYS plus MEMDA_API_TOKEN, the
// fallback server.js:5868-5873 exports into process.env) are scrubbed for a worker launch and
// preserved for an interactive one -- a worker returns its result to its lead, it never
// drives CTM.
S.test('sanitizeInheritedAgentEnv strips every runtime token alias for a worker and keeps all four for an interactive session', () => {
  const tokenEnv = { MEMDA_CTM_TOKEN: 'a', MEMDA_API_TOKEN: 'b', CTM_TOKEN: 'c', CTM_API_TOKEN: 'd', PATH: '/usr/bin' };
  const worker = S.sanitizeInheritedAgentEnv({ ...tokenEnv }, 'claude');
  for (const key of S.WORKER_TOKEN_KEYS) assert.equal(worker[key], undefined, `${key} must not reach a claude worker`);
  assert.equal(worker.PATH, '/usr/bin');
  assert.equal(worker.CTM_WORKER_AGENT, 'claude');
  const codexWorker = S.sanitizeInheritedAgentEnv({ ...tokenEnv }, 'codex');
  for (const key of S.WORKER_TOKEN_KEYS) assert.equal(codexWorker[key], undefined, `${key} must not reach a codex worker`);
  assert.equal(codexWorker.PATH, '/usr/bin');
  assert.equal(codexWorker.CTM_WORKER_AGENT, 'codex');
  const interactive = S.sanitizeInheritedAgentEnv({ ...tokenEnv });
  for (const key of S.WORKER_TOKEN_KEYS) assert.equal(interactive[key], tokenEnv[key], `an interactive session keeps ${key}`);
  assert.equal(interactive.PATH, '/usr/bin');
  assert.equal(interactive.CTM_WORKER_AGENT, undefined);
});

// ---- A delegated
// worker's env carries no CTM API ADDRESS. packages/agent/memory/ctm-context-client.js's resolveApiBaseUrl
// prefers an explicit base URL and otherwise falls back to `http://127.0.0.1:${CTM_PORT || 3456}`;
// in a worker with CTM_PORT inherited that fallback is the PRIMARY (the incident).
// deletes the three address aliases and sets the client's EXISTING `MEMDA_CTM_API='0'` switch, which
// resolves `''` so calls throw `ctm_api_unavailable` instead of reaching primary. Interactive
// sessions are unchanged (the strip is worker-only).
S.WORKER_CTM_API_KEYS = ['CTM_SESSION_MEMORY_API_BASE_URL', 'CTM_API_BASE_URL', 'CTM_BASE_URL'];

S.test('sanitizeInheritedAgentEnv strips every CTM API address alias for a worker and preserves them for an interactive session', () => {
  assert.deepEqual(S.WORKER_STRIPPED_CTM_API_KEYS, S.WORKER_CTM_API_KEYS,
    'the exported strip list is exactly the three aliases resolveApiBaseUrl reads');
  for (const agent of ['claude', 'codex']) {
    const env = S.sanitizeInheritedAgentEnv(assertNo.plantedCtmApiEnv(), agent);
    for (const key of S.WORKER_CTM_API_KEYS) assert.equal(env[key], undefined, `${agent} worker must not carry ${key}`);
    assert.equal(env.MEMDA_CTM_API, '0', `${agent} worker must carry the client's existing no-API switch`);
    assert.equal(env.CTM_WORKER_AGENT, agent);
    assert.equal(env.PATH, '/usr/bin');
  }
  // A worker must OVERRIDE an inherited truthy switch, not merely leave the worker branch without one.
  for (const agent of ['claude', 'codex']) {
    const env = S.sanitizeInheritedAgentEnv({ ...assertNo.plantedCtmApiEnv(), MEMDA_CTM_API: '1' }, agent);
    assert.equal(env.MEMDA_CTM_API, '0', `${agent} worker overrides an inherited MEMDA_CTM_API`);
  }
  // An interactive session (explicitWorkerAgent undefined) keeps all three aliases and its
  // own MEMDA_CTM_API, and never gains one it did not have.
  const interactive = S.sanitizeInheritedAgentEnv({ ...assertNo.plantedCtmApiEnv(), MEMDA_CTM_API: '1' });
  for (const key of S.WORKER_CTM_API_KEYS) assert.equal(interactive[key], 'http://127.0.0.1:3456', `an interactive session keeps ${key}`);
  assert.equal(interactive.MEMDA_CTM_API, '1');
  const interactiveNoSwitch = S.sanitizeInheritedAgentEnv(assertNo.plantedCtmApiEnv());
  for (const key of S.WORKER_CTM_API_KEYS) assert.equal(interactiveNoSwitch[key], 'http://127.0.0.1:3456', `an interactive session keeps ${key}`);
  assert.equal(interactiveNoSwitch.MEMDA_CTM_API, undefined, 'an interactive session never gains the switch');
});

S.test('a real resolveCreateLaunchParams worker spawn env has no CTM API address, keeps CTM_PORT, and resolves the fail-closed empty base URL', () => {
  // Plant the aliases + a truthy switch in the PARENT process env -- the same `{ ...process.env }`
  // spread resolveCreateLaunchParams performs -- so the strip is proven against real inheritance,
  // never vacuous absence. Restored in `finally` (no module-top-level process.env writes).
  const prior = {};
  for (const key of [...S.WORKER_CTM_API_KEYS, 'MEMDA_CTM_API']) prior[key] = process.env[key];
  for (const key of S.WORKER_CTM_API_KEYS) process.env[key] = 'http://127.0.0.1:3456';
  process.env.MEMDA_CTM_API = '1';
  try {
    // Non-vacuity control: the SAME planting reaches an interactive (no CTM_WORKER_AGENT) launch.
    const interactiveEnv = S.resolveCreateLaunchParams(assertNo.launchCtx()).env;
    for (const key of S.WORKER_CTM_API_KEYS) assert.equal(interactiveEnv[key], 'http://127.0.0.1:3456', `control: the planted ${key} reaches an interactive launch`);
    assert.equal(interactiveEnv.MEMDA_CTM_API, '1', 'control: an interactive launch keeps its inherited switch');

    const { resolveApiBaseUrl } = require('@memda/agent/memory/ctm-context-client');
    for (const agent of ['claude', 'codex']) {
      const env = S.resolveCreateLaunchParams(assertNo.launchCtx({
        msg: { title: '', label: '', cmd: 'sh', args: [], cwd: '/tmp/proj', env: { CTM_WORKER_AGENT: agent } },
      })).env;
      for (const key of S.WORKER_CTM_API_KEYS) assert.equal(env[key], undefined, `${agent}: ${key} must not reach the spawn env`);
      assert.equal(env.MEMDA_CTM_API, '0', `${agent}: the spawn env carries the no-API switch`);
      assert.equal(env.CTM_PORT, '3456', `${agent}: buildTelemetryEnv runs after the strip, so CTM_PORT survives`);
      assert.equal(resolveApiBaseUrl(env), '', `${agent}: the CTM client fails closed (ctm_api_unavailable)`);
      // A worker that is HANDED an explicit base URL still works: the address strip is inheritance-
      // scoped, and an explicit donor (a test/script) is the stated allowance.
      assert.equal(resolveApiBaseUrl({ ...env, CTM_BASE_URL: 'http://127.0.0.1:4999' }), 'http://127.0.0.1:4999');
    }
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

// ---- Sandbox parity: the lead posture axis. A
// worker's sandbox must never be looser than its lead's. readLeadPosture()'s result (see
// delegate-worker-parent-resolution.test.js for the posture-READING side) is one of:
//   read-only                              -> the caller REFUSES with 403 (asserted there);
//   workspace-write + network off          -> Claude: --settings JSON gains sandbox
//     {enabled, failIfUnavailable:true, allowUnsandboxedCommands:false,
//      network:{allowedDomains:[]}} (never allowLocalBinding -- on macOS it opens every
//     localhost port, including primary CTM); Codex: -c sandbox_workspace_write.network_access=false;
//   workspace-write + network on            -> same, but allowedDomains = the lead's list when
//     known else [], and network_access=true;
//   danger-full-access / none (a Claude lead without a CTM sandbox) -> today's argv, unchanged;
//   NO posture (null -- an unresolved caller)   -> today's argv, unchanged.
// The confined unknown_default posture belongs ONLY to a RESOLVED Codex lead whose evidence
// cannot be read -- never to an unresolved caller.
{ const __split_t = require('../../../lib/session-create/worker-launch-sandbox'); S.workerSandboxArgs = __split_t.workerSandboxArgs; S.readLeadPosture = __split_t.readLeadPosture; }

S.test('workerSandboxArgs follows the posture table for both harnesses', () => {
  for (const posture of assertNo.matrixPostures()) {
    const { claudeSettingsSandbox, codexArgs } = S.workerSandboxArgs({ harness: 'claude-code', leadPosture: posture.leadPosture });
    assert.deepEqual(claudeSettingsSandbox, posture.claudeSandbox, `claude ${posture.label}`);
    assert.deepEqual(codexArgs, [], `claude harness carries no codex args (${posture.label})`);
    const codex = S.workerSandboxArgs({ harness: 'codex-cli', leadPosture: posture.leadPosture });
    assert.equal(codex.claudeSettingsSandbox, null, `codex ${posture.label}`);
    if (posture.codexArg === null) {
      assert.deepEqual(codex.codexArgs, [], `codex ${posture.label}: no extra args (today's -s workspace-write stays)`);
    } else {
      assert.deepEqual(codex.codexArgs, ['-c', posture.codexArg], `codex ${posture.label}`);
    }
  }
  // A read-only lead never reaches argv building -- workerSandboxArgs throws (the caller
  // refuses with 403 worker_exceeds_lead_sandbox first).
  assert.throws(() => S.workerSandboxArgs({ harness: 'claude-code', leadPosture: { source: 'codex_turn_context', sandbox: 'read-only', network: 'off', allowedDomains: null, cwd: '/lead' } }), /read-only/);
  assert.throws(() => S.workerSandboxArgs({ harness: 'codex-cli', leadPosture: { source: 'codex_turn_context', sandbox: 'read-only', network: 'off', allowedDomains: null, cwd: '/lead' } }), /read-only/);
});

S.test('a launch with no leadPosture (absent or explicit null) behaves exactly as today (no sandbox key, no extra args)', () => {
  for (const leadPosture of [undefined, null]) {
    for (const agent of ['claude', 'codex']) {
      const launch = S.resolveWorkerLaunchParams({
        agent, alias: 'matrix-route', model: agent === 'codex' ? 'gpt-5' : 'claude-sonnet-5',
        token: assertNo.fakeToken(), proxyPort: 3459,
        briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
        leadPosture,
      });
      const joined = JSON.stringify(launch.args);
      assert.ok(!joined.includes('sandbox'), `agent=${agent} leadPosture=${leadPosture}: no sandbox string anywhere in argv`);
      if (agent === 'claude') {
        const settings = JSON.parse(launch.args[launch.args.indexOf('--settings') + 1]);
        assert.equal(settings.sandbox, undefined, `agent=claude leadPosture=${leadPosture}: no sandbox key without a lead posture`);
      } else {
        assert.ok(!launch.args.includes('sandbox_workspace_write.network_access=false'), `agent=codex leadPosture=${leadPosture}: no network_access arg without a posture`);
      }
    }
  }
  // An unresolved caller (fail-open -> leadPosture null) produces today's argv
  // plus the worker secret-read guard: Claude carries a --settings JSON whose ONLY key is
  // permissions.deny (the guard -- no cleanupPeriodDays without setting sources, no sandbox block);
  // Codex carries NO -c sandbox_workspace_write override at all.
  const claude = S.resolveWorkerLaunchParams({
    agent: 'claude', alias: 'matrix-route', model: 'claude-sonnet-5',
    token: assertNo.fakeToken(), proxyPort: 3459,
    briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
    leadPosture: null,
  });
  assert.equal(claude.args.filter((a) => a === '--settings').length, 1, 'exactly one --settings for an unresolved caller');
  // Built from the exported rules (never a hand-copied list) so it tracks the isolated HOME/data dir.
  const { workerSecretReadDenyRules } = require('../../../lib/session-create/worker-launch-sandbox');
  assert.deepEqual(
    JSON.parse(claude.args[claude.args.indexOf('--settings') + 1]),
    { permissions: { deny: workerSecretReadDenyRules() } },
    'the unresolved-caller --settings JSON is the guard alone',
  );
  const codex = S.resolveWorkerLaunchParams({
    agent: 'codex', alias: 'matrix-route', model: 'gpt-5',
    token: assertNo.fakeToken(), proxyPort: 3459,
    briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
    leadPosture: null,
  });
  assert.ok(!codex.args.some((a) => String(a).startsWith('sandbox_workspace_write.network_access')), 'the unresolved-caller Codex argv carries no sandbox_workspace_write override');
});

// The authority matrix × the posture axis = 32 × 4 = 128 cases. Every case keeps its
// assertions AND asserts the posture table for its posture.
S.test('authority matrix: every profile × agent × mcpServers × settingSources × allowedTools × leadPosture case is confined (128 cases)', () => {
  const cases = assertNo.matrixCases();
  assert.equal(cases.length, 32, 'the base matrix is 2×2×2×2×2 = 32 cases');
  const postures = assertNo.matrixPostures();
  let checked = 0;
  for (const { workerProfile, agent, mcpServers, settingSources, allowedTools } of cases) {
    for (const posture of postures) {
      const label = `profile=${workerProfile} agent=${agent} mcp=${Object.keys(mcpServers).join(',') || 'none'} `
        + `sources=${settingSources.join(',')} tools=${allowedTools ? allowedTools.join(',') : 'default'} ${posture.label}`;
      const launch = S.resolveWorkerLaunchParams({
        agent, workerProfile, alias: 'matrix-route', model: agent === 'codex' ? 'gpt-5' : 'claude-sonnet-5',
        token: assertNo.fakeToken(), proxyPort: 3459,
        briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
        mcpServers, settingSources, allowedTools, cleanupPeriodDays: 99999,
        leadPosture: posture.leadPosture,
      });
      checked += 1;
      assert.equal(launch.env.MEMDA_CTM_TOKEN, undefined, label);
      // All four runtime-token aliases are absent from the launch env AND
      // stripped from the poisoned inherited spawn env (all four set in before()).
      assertNo.assertNoRuntimeTokenAlias(launch.env, label);
      const spawnEnv = assertNo.buildSpawnEnv({ cmd: launch.cmd, launchEnv: launch.env, inheritedEnv: process.env });
      S.sanitizeInheritedAgentEnv(spawnEnv, launch.env.CTM_WORKER_AGENT);
      assertNo.assertNoRuntimeTokenAlias(spawnEnv, label);
      if (agent === 'claude') {
        const denyAt = launch.args.indexOf('--disallowedTools');
        assert.ok(denyAt >= 0, `${label}: --disallowedTools must appear`);
        assert.equal(launch.args[denyAt + 1], S.DENIED_TOOLS_ARG, `${label}: deny list is the exact WORKER_DENIED_TOOLS string`);
        assert.equal(launch.args.filter((a) => a === '--disallowedTools').length, 1, `${label}: the deny appears exactly once`);
        const settingsCount = launch.args.filter((a) => a === '--settings').length;
        assert.equal(settingsCount, 1, `${label}: exactly one --settings`);
        if (settingsCount === 1) {
          const settings = JSON.parse(launch.args[launch.args.indexOf('--settings') + 1]);
          assert.equal(settings.cleanupPeriodDays, settingSources.includes('user') ? undefined : 99999, `${label}`);
          if (posture.claudeSandbox) {
            assert.deepEqual(settings.sandbox, posture.claudeSandbox, `${label}: the sandbox block follows the table`);
            assert.equal(JSON.stringify(settings).includes('allowLocalBinding'), false, `${label}: never allowLocalBinding`);
          } else {
            assert.equal(settings.sandbox, undefined, `${label}: no sandbox key for a posture of ${posture.leadPosture.sandbox}`);
          }
        }
      } else {
        for (const feature of ['multi_agent', 'multi_agent_v2']) {
          let found = false;
          for (let i = 0; i < launch.args.length - 1; i += 1) {
            if (launch.args[i] === '--disable' && launch.args[i + 1] === feature) found = true;
          }
          assert.ok(found, `${label}: --disable ${feature} must appear`);
        }
        assert.ok(launch.args.includes('--disable') && launch.args[launch.args.indexOf('--disable') + 1] === 'apps', `${label}: --disable apps stays`);
        if (posture.codexArg) {
          const at = launch.args.indexOf(posture.codexArg);
          assert.ok(at > 0, `${label}: ${posture.codexArg} must appear`);
          assert.equal(launch.args[at - 1], '-c', `${label}: the sandbox override is a -c pair`);
        } else {
          assert.ok(!launch.args.some((a) => String(a).startsWith('sandbox_workspace_write.network_access')), `${label}: no network_access override for this posture`);
        }
      }
    }
  }
  assert.equal(checked, 128, '32 base cases × 4 postures = 128 cases');
});

// A Codex lead whose turn context is unavailable (no resolver, a thrown call, or no
// turn context in the result) yields the confined unknown_default posture, never fail-open.
// Follow-ups: each confined posture also names its reason (the full reason
// coverage lives in tests/worker-posture-reason.test.js).
S.test('readLeadPosture fails toward confinement when the Codex turn context is unavailable', async () => {
  const parent = { id: 'ctm-lead-codex', cmd: 'codex', cwd: '/lead', _claudeSessionId: 'thread-lead-1', _providerResumeId: '' };
  // No resolver dep at all.
  assert.deepEqual(await S.readLeadPosture({ parent, deps: {} }), { source: 'unknown_default', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/lead', reason: 'no_thread', writableRoots: [] });
  // A resolver that throws.
  assert.deepEqual(
    await S.readLeadPosture({ parent, deps: { resolveAgentModelsOffThread: async () => { throw new Error('pool down'); } } }),
    { source: 'unknown_default', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/lead', reason: 'pool_failed', writableRoots: [] },
  );
  // A resolver that returns no turn context.
  assert.deepEqual(
    await S.readLeadPosture({ parent, deps: { resolveAgentModelsOffThread: async () => [{ id: 'ctm-lead-codex' }] } }),
    { source: 'unknown_default', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/lead', reason: 'no_turn_context', writableRoots: [] },
  );
  // A lead with no thread id at all cannot be probed -> confined.
  assert.deepEqual(
    await S.readLeadPosture({ parent: { ...parent, _claudeSessionId: '', _providerResumeId: '' }, deps: { resolveAgentModelsOffThread: async () => [] } }),
    { source: 'unknown_default', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/lead', reason: 'no_thread', writableRoots: [] },
  );
  // An unknown sandbox type in the turn context -> confined, never a looser guess.
  assert.deepEqual(
    await S.readLeadPosture({ parent, deps: { resolveAgentModelsOffThread: async () => [{ id: 'ctm-lead-codex', turnContext: { sandbox: { type: 'weird-mode', networkAccess: true, writableRoots: [] }, allowedDomains: null, cwd: '/lead' } }] } }),
    { source: 'unknown_default', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/lead', reason: 'unknown_sandbox_type', writableRoots: [] },
  );
});

// A resolved Codex lead's turn context drives the posture; a Claude lead's comes
// from the launch flags; no parent = NO posture (null -- fail-open, today's argv).
S.test('readLeadPosture maps a resolved lead to the posture', async () => {
  const sandboxOff = { type: 'workspace-write', networkAccess: false, writableRoots: ['/lead'] };
  const sandboxOn = { type: 'workspace-write', networkAccess: true, writableRoots: ['/lead'] };
  const parent = { id: 'ctm-lead-codex', cmd: 'codex', cwd: '/lead', _claudeSessionId: 'thread-lead-1', _providerResumeId: '' };
  const resolve = (turnContext) => ({ resolveAgentModelsOffThread: async (items) => {
    assert.equal(items.length, 1);
    assert.equal(items[0].agentType, 'codex');
    assert.equal(items[0].wantTurnContext, true);
    assert.equal(items[0].codexThreadId, 'thread-lead-1');
    assert.equal(items[0].directory, '/lead');
    return [{ id: 'ctm-lead-codex', turnContext }];
  } });
  assert.deepEqual(
    await S.readLeadPosture({ parent, deps: resolve({ sandbox: sandboxOff, allowedDomains: null, cwd: '/lead', model: 'gpt-5.6-terra' }) }),
    { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/lead', writableRoots: ['/lead'] },
  );
  assert.deepEqual(
    await S.readLeadPosture({ parent, deps: resolve({ sandbox: sandboxOn, allowedDomains: ['api.example.com'], cwd: '/lead', model: 'gpt-5.6-terra' }) }),
    { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'on', allowedDomains: ['api.example.com'], cwd: '/lead', writableRoots: ['/lead'] },
  );
  // A read-only lead: the posture itself is read-only; the caller refuses (the 403 test
  // lives in delegate-worker-parent-resolution.test.js).
  assert.deepEqual(
    await S.readLeadPosture({ parent, deps: resolve({ sandbox: { type: 'read-only', networkAccess: false, writableRoots: [] }, allowedDomains: null, cwd: '/lead', model: 'gpt-5.6-terra' }) }),
    { source: 'codex_turn_context', sandbox: 'read-only', network: 'off', allowedDomains: null, cwd: '/lead', writableRoots: [] },
  );
  // danger-full-access: today's argv (no sandbox block).
  assert.deepEqual(
    await S.readLeadPosture({ parent, deps: resolve({ sandbox: { type: 'danger-full-access', networkAccess: true, writableRoots: [] }, allowedDomains: null, cwd: '/lead', model: 'gpt-5.6-terra' }) }),
    { source: 'codex_turn_context', sandbox: 'danger-full-access', network: 'on', allowedDomains: null, cwd: '/lead', writableRoots: [] },
  );
  // A Claude lead without the hook sandbox -> source ctm_launch, sandbox none.
  assert.deepEqual(
    await S.readLeadPosture({ parent: { id: 'ctm-lead-claude', cmd: 'claude', cwd: '/lead', _approvalHookEnabled: false }, deps: {} }),
    { source: 'ctm_launch', sandbox: 'none', network: 'on', allowedDomains: null, cwd: '/lead', writableRoots: [] },
  );
  // No parent at all -> NO posture (fail-open: an unresolved caller keeps
  // today's argv; the confined unknown_default belongs only to a resolved Codex lead).
  assert.equal(await S.readLeadPosture({ parent: null, deps: {} }), null);
  assert.equal(await S.readLeadPosture({ deps: {} }), null);
});

// ---- The PURE
// native-model launch leaf — native argument projection. Every case below drives the REAL module:
// no fake parser, no CLI/help probe, no real user settings file, no sleeps. Nothing here mints
// approval — the projection is a bounded, detached read of an argv the caller already holds, and it
// never decides to launch or block a legacy process.
//
// The parser cases exist because the existing settings guard ALONE is not a model parser (the `-cn`
// counterexample in the first case) and because the existing string helpers (`stripModelFlags`,
// `stripCodexEffortFlags`) have no required-operand, terminator or config-assignment context: they
// would strip a model-looking OPERAND of another required option, or a post-terminator prompt token.
{ const __split_t = require('../../../lib/session-model-launch-policy'); S.projectNativeModelArguments = __split_t.projectNativeModelArguments; }

S.INVALID_ARGS = (reason) => ({ status: 'invalid', code: 'native_model_arguments_invalid', reason });

S.test('projection: the -cn cluster is a real Claude parser disagreement, -dn is the accepted mirror', () => {
  // Eager sees `--model sonnet`; Commander reads `-c` as a boolean and the REQUIRED `-n` with the
  // literal `--model` as its operand, so `sonnet` is a positional. A single-parser scan — or the
  // settings guard alone, which happily accepts this argv — would mint a model selection from
  // nothing, so the two consumption paths must agree before any span is believed.
  assert.deepEqual(
    S.projectNativeModelArguments({ agentType: 'claude', args: ['-cn', '--model', 'sonnet'] }),
    S.INVALID_ARGS('consumption-disagreement'),
  );
  // `-dn`: Commander reads `-d` as an OPTIONAL option whose attached value is `n`, so both parsers
  // agree the model option is the one after the cluster.
  assert.deepEqual(S.projectNativeModelArguments({ agentType: 'claude', args: ['-dn', '--model', 'sonnet'] }), {
    status: 'ready',
    agentType: 'claude',
    interactive: true,
    command: null,
    commandIndex: null,
    terminatorIndex: 3,
    models: [{ start: 1, end: 3, value: 'sonnet', form: 'long-separate' }],
    efforts: [],
  });
});

S.test('projection: a model-looking operand stays an operand and a consumed -- is not the terminator', () => {
  const projected = (args) => S.projectNativeModelArguments({ agentType: 'claude', args });
  // `--append-system-prompt` / `--name` take a REQUIRED operand; `--model opus` here IS that operand
  // (both parsers agree), so the argv carries no model selection at all.
  for (const args of [['--append-system-prompt', '--model', 'opus'], ['--name', '--model', 'opus']]) {
    assert.deepEqual(projected(args), {
      status: 'ready',
      agentType: 'claude',
      interactive: true,
      command: null,
      commandIndex: null,
      terminatorIndex: 3,
      models: [],
      efforts: [],
    });
  }
  // A required operand may be the literal `--`: it is CONSUMED, so it is not the terminator and the
  // following `--model opus` is a real pre-terminator option.
  const consumed = projected(['--append-system-prompt', '--', '--model', 'opus']);
  assert.equal(consumed.terminatorIndex, 4, 'the consumed `--` is not the real terminator');
  assert.deepEqual(consumed.models, [{ start: 2, end: 4, value: 'opus', form: 'long-separate' }]);
  // A REAL terminator stops the scan: the trailing `--model x` is a prompt token, never a span.
  const real = projected(['--model', 'opus', '--', '--model', 'x']);
  assert.equal(real.terminatorIndex, 2);
  assert.deepEqual(real.models, [{ start: 0, end: 2, value: 'opus', form: 'long-separate' }]);
  assert.deepEqual(projected(['--', '--model', 'opus']).models, []);
});

S.test('projection: noninteractive modes/subcommands never report a fresh interactive action', () => {
  const cases = [
    ['claude', ['--resume', 'abc', '--model', 'opus']],
    ['claude', ['-r', 'abc', '--model', 'opus']],
    ['claude', ['-p', '--model', 'opus']],
    ['claude', ['--print', '--model=opus']],
    ['claude', ['--continue', '--model', 'opus']],
    ['claude', ['--fork-session', '--model', 'opus']],
    ['claude', ['mcp', '--model', 'opus']],
    ['codex', ['exec', '-m', 'gpt-5']],
    ['codex', ['resume', '5e55efc0-5e55-4359-83af-25bacb2127fb', '-m', 'gpt-5']],
    ['codex', ['fork', 'abc', '--model=gpt-5']],
    ['codex', ['--help']],
    ['codex', ['-V']],
    ['codex', ['help']],
  ];
  for (const [agentType, args] of cases) {
    const label = `${agentType} ${args.join(' ')}`;
    const projection = S.projectNativeModelArguments({ agentType, args });
    assert.equal(projection.status, 'ready', label);
    assert.equal(projection.interactive, false, `${label}: not a fresh interactive action`);
  }
});

S.test('projection: variadic image operands cannot become Codex commands', () => {
  const args = ['-i', 'first.png', 'resume', '-m', 'gpt-5'];
  const projected = S.projectNativeModelArguments({ agentType: 'codex', args });
  assert.equal(projected.status, 'ready');
  assert.equal(projected.command, null, 'resume is another image operand before the next option');
  assert.equal(projected.interactive, true);
  const afterPrompt = S.projectNativeModelArguments({ agentType: 'codex', args: ['ordinary prompt', '-m', 'gpt-5'] });
  assert.equal(afterPrompt.models[0].value, 'gpt-5', 'only the real terminator ends option recognition');
});

S.test('Codex: model configuration refuses multiline and bare date values', () => {
  for (const assignment of ['model=\n"gpt-5"', '\nmodel="gpt-5"', 'model=2026-10-16',
    'model=1979-05-27T07:32:00Z', 'model=07:32:00']) {
    assert.equal(S.projectNativeModelArguments({ agentType: 'codex', args: ['-c', assignment] }).status,
      'invalid', JSON.stringify(assignment));
  }
  assert.equal(S.projectNativeModelArguments({ agentType: 'codex', args: ['-c', 'model="2026-10-16"'] }).models[0].value,
    '2026-10-16', 'a quoted scalar remains a string under the existing model grammar');
});

S.test('exported projection boundaries return bounded refusal for non-record inputs', () => {
  const api = S.projectNativeModelArguments;
  for (const input of [null, [], 'invalid', 7, new Date(0)]) {
    let result;
    assert.doesNotThrow(() => { result = api(input); });
    assert.equal(result.status, 'invalid');
    assert.equal(result.code, 'native_model_arguments_invalid');
  }
  // a null-prototype top-level record is a positive input shape
  const nullProto = Object.assign(Object.create(null), { agentType: 'claude', args: ['--model', 'opus'] });
  assert.equal(S.projectNativeModelArguments(nullProto).status, 'ready');
});

S.test('bounded argv/descriptor caps, a frozen detached descriptor and invalid-DTO refusal', () => {
  const descriptor = S.projectNativeModelArguments({ agentType: 'claude', args: ['--model', 'opus'] });
  assert.deepEqual(Object.keys(descriptor), ['status', 'agentType', 'interactive', 'command', 'commandIndex', 'terminatorIndex', 'models', 'efforts']);
  assert.ok(Object.isFrozen(descriptor) && Object.isFrozen(descriptor.models) && Object.isFrozen(descriptor.models[0]));
  assert.equal(JSON.stringify(descriptor).includes('--model'), false, 'the descriptor never carries raw argv');
  // The descriptor is bounded (4096 bytes) while an ordinary prompt is not.
  const dense = [];
  for (let index = 0; index < 100; index += 1) dense.push('--model', 'opus');
  assert.deepEqual(S.projectNativeModelArguments({ agentType: 'claude', args: dense }), S.INVALID_ARGS('descriptor-too-large'));
  assert.deepEqual(S.projectNativeModelArguments({ agentType: 'claude', args: new Array(1025).fill('prompt') }), S.INVALID_ARGS('arguments-invalid'));
  assert.deepEqual(S.projectNativeModelArguments({ agentType: 'claude', args: ['x'.repeat(1024 * 1024 + 1)] }), S.INVALID_ARGS('arguments-invalid'));
  assert.deepEqual(S.projectNativeModelArguments({ agentType: 'claude', args: [1] }), S.INVALID_ARGS('arguments-invalid'));
  assert.deepEqual(S.projectNativeModelArguments({ agentType: 'claude', args: 'not-an-array' }), S.INVALID_ARGS('arguments-invalid'));
  assert.deepEqual(S.projectNativeModelArguments({ agentType: 'gemini', args: [] }), S.INVALID_ARGS('unsupported-agent'));
  const args = ['--model', 'opus', '--resume', 'abc'];
  const snapshot = JSON.stringify(args);
  S.projectNativeModelArguments({ agentType: 'claude', args });
  assert.equal(JSON.stringify(args), snapshot, 'the projection never mutates the input argv');
});

// ---- Follow-up controls (the corrections + the late after-prompt note).

S.test('Codex: command inventory scope, with operand and later-positional controls', () => {
  const projected = (args) => S.projectNativeModelArguments({ agentType: 'codex', args });
  // Options BEFORE and AFTER a recognised first command token: the command is still the command, and
  // the spans around it are still the spans.
  const before = projected(['-m', 'gpt-5', 'e']);
  assert.equal(before.command, 'e');
  assert.equal(before.commandIndex, 2);
  assert.equal(before.interactive, false);
  assert.deepEqual(before.models, [{ start: 0, end: 2, value: 'gpt-5', form: 'short-separate' }]);
  assert.equal(projected(['exec-server', '--search']).command, 'exec-server');
  assert.equal(projected(['migrate-rollouts', '--search']).command, 'migrate-rollouts');
  // CONTROL: the same word as another option's OPERAND is not a command …
  const operand = ['--cd', 'resume', '--model', 'gpt-5'];
  assert.equal(projected(operand).command, null);
  assert.equal(projected(operand).interactive, true);
  assert.deepEqual(projected(operand).models, [{ start: 2, end: 4, value: 'gpt-5', form: 'long-separate' }]);
  // … and neither is a LATER ordinary positional word after a prompt has begun.
  const later = projected(['a plain prompt', 'update']);
  assert.equal(later.command, null);
  assert.equal(later.interactive, true);
  // A command-looking IMAGE operand is an operand too.
  assert.equal(projected(['-i', 'update.png', 'resume']).command, null);
});

S.test('Codex: variadic image operands (long and short) and the real terminator', () => {
  const projected = (args) => S.projectNativeModelArguments({ agentType: 'codex', args });
  // Short: the first image value is required, then every following non-option token is another image
  // operand — so the command-looking filename is not a command.
  const short = projected(['-i', 'a.png', 'b.png', 'resume', '--model', 'gpt-5']);
  assert.equal(short.status, 'ready');
  assert.equal(short.command, null);
  assert.equal(short.interactive, true);
  assert.deepEqual(short.models, [{ start: 4, end: 6, value: 'gpt-5', form: 'long-separate' }]);
  // Long, with a second image option ending the first option's operand run; both spellings stay
  // within the already-supported equals/separate forms (no invented attached spelling).
  const long = ['--image', 'a.png', 'b.png', '--image=c.png', '-m', 'gpt-5'];
  assert.equal(projected(long).command, null);
  assert.equal(projected(long).interactive, true);
  assert.deepEqual(projected(long).models, [{ start: 4, end: 6, value: 'gpt-5', form: 'short-separate' }]);
  // A real `--` ends image operands: everything after it is a prompt operand.
  const terminated = ['-i', 'a.png', '--', 'resume', '-m', 'gpt-5'];
  assert.equal(projected(terminated).terminatorIndex, 2);
  assert.equal(projected(terminated).command, null);
  assert.deepEqual(projected(terminated).models, []);
  // A missing first image value is refused rather than given a guessed operand.
  assert.equal(projected(['-i']).status, 'invalid');
  assert.equal(projected(['--image', '-m', 'gpt-5']).status, 'invalid');
});

S.test('Claude: help/version eligibility, clustered shorts and required-operand controls', () => {
  const projected = (args) => S.projectNativeModelArguments({ agentType: 'claude', args });
  for (const args of [['--help', '--model', 'opus'], ['--version', '--model', 'opus'],
    ['-h', '--model', 'opus'], ['-v', '--model', 'opus'], ['-hv', '--model', 'opus']]) {
    const label = args.join(' ');
    assert.equal(projected(args).status, 'ready', label);
    assert.equal(projected(args).interactive, false, label);
  }
  // CONTROL: a help-looking token that is another option's required OPERAND is not a flag …
  const operand = projected(['--name', '-h', '--model', 'opus']);
  assert.equal(operand.interactive, true);
  assert.deepEqual(operand.models, [{ start: 2, end: 4, value: 'opus', form: 'long-separate' }]);
  // … and neither is a post-terminator prompt token.
  const terminated = projected(['--model', 'opus', '--', '-v']);
  assert.equal(terminated.interactive, true);
  assert.equal(terminated.terminatorIndex, 2);
});