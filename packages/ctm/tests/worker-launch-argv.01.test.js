'use strict';
// Pins resolveWorkerLaunchParams()'s Claude argv shape byte-for-byte (order and
// content, minus the prompt) for the default prompt-diet case and each opt-in shape, plus
// the Codex shape (unchanged) and the universal "--bare never appears" rule.

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveWorkerLaunchParams, REVIEW_CLAUDE_ALLOWED_TOOLS } = require('../lib/create/resolve-launch-params');
const { WORKER_DENIED_TOOLS, workerSecretReadDenyRules } = require('../lib/session-create/worker-launch-sandbox');
// Every Claude worker argv carries the fixed --disallowedTools deny list and exactly one --settings
// right after --setting-sources; it also adds --disable multi_agent/--disable multi_agent_v2 next
// to codex's --disable apps. The --settings JSON always carries the worker secret-read guard's
// permissions.deny rules (worker-launch-sandbox.js), plus cleanupPeriodDays and/or the sandbox block
// when they apply. The goldens below were updated for that shape — nothing they previously checked
// was dropped.
//
// The guard rules are built from the EXPORTED workerSecretReadDenyRules() (never a hand-copied list),
// so the expectation tracks the runner's isolated HOME/data dir instead of a fixed path.
// GUARD_PERMISSIONS is the fragment every worker's JSON carries; sandboxSettingsJson(sandbox) puts
// the block ahead of it, preserving workerClaudeSettingsArgs's key order.

function fakeToken() {
  return 'ctmw_' + '5'.repeat(32);
}
const BASE_OPTS = {
  agent: 'claude', alias: 'anthropic-oauth', model: 'claude-sonnet-5', token: fakeToken(), proxyPort: 3459,
  briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md',
};
const DENIED_TOOLS_ARG = WORKER_DENIED_TOOLS.join(' ');
const GUARD_PERMISSIONS = { permissions: { deny: workerSecretReadDenyRules() } };
const GUARD_SETTINGS_JSON = JSON.stringify(GUARD_PERMISSIONS);
const sandboxSettingsJson = (sandbox) => JSON.stringify({ sandbox, ...GUARD_PERMISSIONS });
// The fixed deny pair + the always-present --settings pair, sitting between
// --setting-sources and the next option in every golden below.
const SANDBOX_ARGS = ['--disallowedTools', DENIED_TOOLS_ARG, '--settings', GUARD_SETTINGS_JSON];
// Everything except the trailing prompt element, which buildWorkerPrompt derives from
// briefPath/cwd/reportPath and is not the shape under test here.
function argsWithoutPrompt(args) {
  return args.slice(0, -1);
}
// Claude's --add-dir accepts one or more paths until the next option. Model must
// therefore follow --add-dir (and any role options) so the final positional prompt
// remains an input instead of becoming another directory argument.
function addDirValuesBeforeNextOption(args) {
  const addDirAt = args.indexOf('--add-dir');
  const values = [];
  for (let i = addDirAt + 1; i < args.length && !args[i].startsWith('-'); i += 1) {
    values.push(args[i]);
  }
  return values;
}
// A codex-cli worker with a catalog path carries `-c model_catalog_json="<abs>"`
// after approval_policy and before -m; null/absent leaves the argv byte-identical to today;
// a relative path is a TypeError (never a silent no-op).
const CODEX_CATALOG_OPTS = {
  agent: 'codex', alias: 'route-x', model: 'deepseek-v4p1-flash', token: fakeToken(), proxyPort: 3459,
  briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/worker-reports/abc-123.md',
};
// The execution-profile resolver feeds --max-turns and the token policy.
const { resolveExecutionProfile, policyFromValues, cliMaxTurns, BASELINE } = require('../lib/session-create/worker-exec-profile');
// ---- worker-profile-calibrate pure functions (CLI end-to-end cases live in tests-integration/delegate-worker-identity-real-db.test.js) ----
const { describe } = require('node:test');
const calibrate = require('../bin/worker-profile-calibrate');
// The default worker profile is now `implementation`, so
// the no-workerProfile goldens below carry the named-role args -- the argv order is otherwise
// byte-identical to the legacy goldens (plus the SANDBOX_ARGS above).
test('Claude worker argv: default shape (no mcpServers, no effort, project+local settings)', () => {
  const launch = resolveWorkerLaunchParams(BASE_OPTS);
  assert.equal(launch.args[launch.args.indexOf('--agent') + 1], 'ctm-implementation-worker');
  assert.deepEqual(argsWithoutPrompt(launch.args), [
    '-p',
    '--permission-mode', 'acceptEdits',
    '--allowedTools', launch.args[4],
    '--max-turns', '60',
    '--strict-mcp-config', `--mcp-config=${JSON.stringify({ mcpServers: {} })}`,
    '--setting-sources', 'project,local',
    ...SANDBOX_ARGS,
    '--output-format', 'stream-json',
    '--verbose', '--add-dir', '/tmp',
    '--agents', launch.args[launch.args.indexOf('--agents') + 1],
    '--agent', 'ctm-implementation-worker',
    '--model', 'claude-sonnet-5',
  ]);
  assert.ok(!launch.args.includes('--bare'));
});
test('Claude worker argv: with mcpServers shape', () => {
  const launch = resolveWorkerLaunchParams({
    ...BASE_OPTS,
    mcpServers: { 'memda': { command: 'node', args: ['bin/memda-mcp-stdio.js'] } },
  });
  assert.deepEqual(argsWithoutPrompt(launch.args), [
    '-p',
    '--permission-mode', 'acceptEdits',
    '--allowedTools', launch.args[4],
    '--max-turns', '60',
    '--strict-mcp-config', `--mcp-config=${JSON.stringify({ mcpServers: { 'memda': { command: 'node', args: ['bin/memda-mcp-stdio.js'] } } })}`,
    '--setting-sources', 'project,local',
    ...SANDBOX_ARGS,
    '--output-format', 'stream-json',
    '--verbose', '--add-dir', '/tmp',
    '--agents', launch.args[launch.args.indexOf('--agents') + 1],
    '--agent', 'ctm-implementation-worker',
    '--model', 'claude-sonnet-5',
  ]);
  assert.ok(!launch.args.includes('--bare'));
});
test('Claude worker argv: with effort shape', () => {
  const launch = resolveWorkerLaunchParams({ ...BASE_OPTS, effort: 'low' });
  assert.equal(launch.env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT, undefined, 'built-in OAuth route keeps native auth behavior');
  assert.deepEqual(argsWithoutPrompt(launch.args), [
    '-p',
    '--permission-mode', 'acceptEdits',
    '--allowedTools', launch.args[4],
    '--max-turns', '60',
    '--strict-mcp-config', `--mcp-config=${JSON.stringify({ mcpServers: {} })}`,
    '--setting-sources', 'project,local',
    ...SANDBOX_ARGS,
    '--effort', 'low',
    '--output-format', 'stream-json',
    '--verbose',
    '--add-dir', '/tmp',
    '--agents', launch.args[launch.args.indexOf('--agents') + 1],
    '--agent', 'ctm-implementation-worker',
    '--model', 'claude-sonnet-5',
  ]);
  assert.ok(!launch.args.includes('--bare'));
});
test('explicit Claude effort enables custom-model effort routing only for that worker', () => {
  const defaultLow = resolveWorkerLaunchParams({ ...BASE_OPTS, alias: 'custom-route', effort: 'low' });
  assert.equal(defaultLow.env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT, '1');
  assert.equal(defaultLow.args[defaultLow.args.indexOf('--effort') + 1], 'low');

  const custom = resolveWorkerLaunchParams({ ...BASE_OPTS, alias: 'custom-route', effort: 'high', prompt: 'keep this worker prompt' });
  assert.equal(custom.env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT, '1');
  assert.equal(custom.args[custom.args.indexOf('--effort') + 1], 'high');
  assert.equal(custom.args.at(-1), 'keep this worker prompt');

  const withoutEffort = resolveWorkerLaunchParams({ ...BASE_OPTS, alias: 'custom-route' });
  assert.equal(withoutEffort.env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT, undefined);

  const codex = resolveWorkerLaunchParams({
    ...BASE_OPTS, agent: 'codex', alias: 'custom-route', effort: 'high',
  });
  assert.equal(codex.env.CLAUDE_CODE_ALWAYS_ENABLE_EFFORT, undefined);
});
test('Claude worker argv: with settingSources shape (inherit user settings)', () => {
  const launch = resolveWorkerLaunchParams({ ...BASE_OPTS, settingSources: ['user', 'project', 'local'] });
  assert.deepEqual(argsWithoutPrompt(launch.args), [
    '-p',
    '--permission-mode', 'acceptEdits',
    '--allowedTools', launch.args[4],
    '--max-turns', '60',
    '--strict-mcp-config', `--mcp-config=${JSON.stringify({ mcpServers: {} })}`,
    '--setting-sources', 'user,project,local',
    ...SANDBOX_ARGS,
    '--output-format', 'stream-json',
    '--verbose',
    '--add-dir', '/tmp',
    '--agents', launch.args[launch.args.indexOf('--agents') + 1],
    '--agent', 'ctm-implementation-worker',
    '--model', 'claude-sonnet-5',
  ]);
  assert.ok(!launch.args.includes('--bare'));
});
test('Claude implementation profile pins the selected model, grants the report directory, and selects the named role', () => {
  const reportPath = '/tmp/worker-reports/worker-1.md';
  const launch = resolveWorkerLaunchParams({ ...BASE_OPTS, reportPath, briefPath: '/tmp/worker-reports/worker-1.brief.md', workerProfile: 'implementation' });
  const modelAt = launch.args.indexOf('--model');
  assert.equal(launch.args[modelAt + 1], 'claude-sonnet-5');
  const addDirAt = launch.args.indexOf('--add-dir');
  assert.equal(launch.args[addDirAt + 1], '/tmp/worker-reports');
  const agentsAt = launch.args.indexOf('--agents');
  assert.ok(agentsAt > 0);
  const role = JSON.parse(launch.args[agentsAt + 1])['ctm-implementation-worker'];
  assert.equal(role.model, 'inherit');
  assert.ok(launch.args.includes('--agent'));
  assert.equal(launch.args[launch.args.indexOf('--agent') + 1], 'ctm-implementation-worker');
  assert.ok(!launch.args.includes('/tmp/brief.md'));
  assert.equal(launch.args.at(-1).includes('/tmp/worker-reports/worker-1.brief.md'), true);
});
// The role definition no longer pins a `tools` allowlist: omitting the key makes
// the role inherit the native subagent tool set, and disallowedTools removes nesting from it.
// The deny list is WORKER_DENIED_TOOLS itself (one source with the --disallowedTools above).
// A review worker's argv
// denies REVIEW_ONLY_DENIED_TOOLS on top of the shared WORKER_DENIED_TOOLS (Bash/Monitor/WebSearch/
// WebFetch/NotebookEdit); an implementation worker's argv keeps exactly WORKER_DENIED_TOOLS, so it
// is byte-identical to the base commit's.
test('a review worker argv denies the five review-only tools; the implementation argv is unchanged', () => {
  const { REVIEW_ONLY_DENIED_TOOLS } = require('../lib/session-create/worker-launch-sandbox');
  const impl = resolveWorkerLaunchParams(BASE_OPTS);
  assert.equal(impl.args[impl.args.indexOf('--disallowedTools') + 1], DENIED_TOOLS_ARG);
  assert.equal(DENIED_TOOLS_ARG.split(' ').includes('Monitor'), false, 'the implementation deny list carries no review-only tool');

  const review = resolveWorkerLaunchParams({ ...BASE_OPTS, workerProfile: 'review', claudeVersion: '9.9.9' });
  const denyAt = review.args.indexOf('--disallowedTools');
  assert.ok(denyAt >= 0, 'the review argv carries --disallowedTools');
  assert.equal(review.args[denyAt + 1], [...WORKER_DENIED_TOOLS, ...REVIEW_ONLY_DENIED_TOOLS].join(' '));
  assert.equal(review.args.filter((a) => a === '--disallowedTools').length, 1, 'exactly one --disallowedTools');
  for (const tool of ['Bash', 'Monitor', 'WebSearch', 'WebFetch', 'NotebookEdit']) {
    assert.ok(review.args[denyAt + 1].split(' ').includes(tool), `the review argv denies ${tool}`);
  }
});

test('the --agents role JSON has no `tools` key and disallowedTools deep-equals WORKER_DENIED_TOOLS', () => {
  const launch = resolveWorkerLaunchParams({ ...BASE_OPTS, workerProfile: 'implementation' });
  const role = JSON.parse(launch.args[launch.args.indexOf('--agents') + 1])['ctm-implementation-worker'];
  assert.ok(!Object.hasOwn(role, 'tools'), 'the role must not carry a tools allowlist');
  // A stray `tools` on the role would silently re-narrow the inherited set; assert it is gone
  // from the serialized JSON too (an own-key check alone would miss a literal `tools: undefined`).
  assert.equal(JSON.stringify(role).includes('"tools"'), false);
  assert.deepEqual(role.disallowedTools, [...WORKER_DENIED_TOOLS]);
  // The prompt text and model are unchanged.
  assert.equal(role.model, 'inherit');
  assert.match(role.prompt, /Do not commit, push, or deploy/);
});
// A default implementation worker's --allowedTools is ['Read','Edit','Write','Bash'] --
// bare Bash, no `Bash(` prefix entry. A caller-supplied list still overrides the default
// byte-for-byte, and the workspace-write posture still emits the identical --settings sandbox
// block (only the default Bash entry differs from before).
test('default --allowedTools carries bare Bash and no Bash( prefix; a caller list overrides it; the sandbox block is unchanged', () => {
  const def = resolveWorkerLaunchParams({ ...BASE_OPTS, workerProfile: 'implementation' });
  assert.equal(def.args[def.args.indexOf('--allowedTools') + 1], 'Read Edit Write Bash');
  assert.ok(def.allowedTools.includes('Bash'));
  assert.equal(def.allowedTools.some((t) => t.startsWith('Bash(')), false, 'no Bash( prefix in the default list');

  // A caller-supplied list wins exactly, prefixes and all.
  const caller = ['Read', 'Edit', 'Write', 'Bash(git status:*)', 'Bash(git diff:*)'];
  const overridden = resolveWorkerLaunchParams({ ...BASE_OPTS, workerProfile: 'implementation', allowedTools: caller });
  assert.deepEqual(overridden.allowedTools, caller);
  assert.equal(overridden.args[overridden.args.indexOf('--allowedTools') + 1], caller.join(' '));

  // The workspace-write posture's sandbox block is byte-identical to before (the guard rides after it).
  const sandboxed = resolveWorkerLaunchParams({
    ...BASE_OPTS, workerProfile: 'implementation',
    leadPosture: { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/lead' },
  });
  assert.equal(sandboxed.args.filter((a) => a === '--settings').length, 1);
  assert.equal(sandboxed.args[sandboxed.args.indexOf('--settings') + 1], sandboxSettingsJson({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, network: { allowedDomains: [] } }));
  // ...and the default Bash entry is the only allowedTools difference under that posture.
  assert.equal(sandboxed.args[sandboxed.args.indexOf('--allowedTools') + 1], 'Read Edit Write Bash');
});
for (const workerProfile of ['legacy', 'implementation']) {
  for (const resumeSessionId of [undefined, 'provider-session']) {
    test(`Claude ${workerProfile} worker prompt survives variadic --add-dir (${resumeSessionId ? 'resume' : 'initial'})`, () => {
      const prompt = 'credential-free replay prompt';
      const launch = resolveWorkerLaunchParams({
        ...BASE_OPTS,
        workerProfile,
        prompt,
        reportPath: '/tmp/worker-reports/worker-1.md',
        ...(resumeSessionId ? { resumeSessionId } : {}),
      });
      const modelAt = launch.args.indexOf('--model');
      const addDirAt = launch.args.indexOf('--add-dir');
      assert.ok(modelAt > addDirAt, 'the fixed model option must terminate --add-dir');
      assert.deepEqual(launch.args.slice(-3), ['--model', 'claude-sonnet-5', prompt]);
      assert.deepEqual(addDirValuesBeforeNextOption(launch.args), ['/tmp/worker-reports']);
      if (resumeSessionId) assert.deepEqual(launch.args.slice(1, 3), ['--resume', resumeSessionId]);
      else assert.ok(!launch.args.includes('--resume'));
      assert.equal(launch.args.at(-1), prompt);
    });
  }
}
test('Codex implementation profile keeps its explicit exec tool diet without a fake named-agent flag', () => {
  const launch = resolveWorkerLaunchParams({
    agent: 'codex', alias: 'route-x', model: 'gpt-5', token: fakeToken(), proxyPort: 3459,
    briefPath: '/tmp/rendered.md', cwd: '/tmp/proj', reportPath: '/tmp/worker-reports/worker-1.md',
    workerProfile: 'implementation',
  });
  assert.ok(!launch.args.includes('--agents'));
  assert.ok(!launch.args.includes('--agent'));
  assert.ok(launch.args.includes('--disable'));
  assert.ok(launch.args.includes('apps'));
});
// Codex argv now gains --add-dir/--output-last-message
// (report is written outside the workspace-write sandbox's default writable root) and a
// `-c mcp_servers={}` prompt-diet override, both exactly once, after
// `-s workspace-write` and before `-c allow_symlinked_codex_home=true`. Claude argv (the
// other branch, above) stays byte-identical.
test('Codex worker argv: golden shape with --add-dir, --output-last-message, and the mcp_servers={} diet override', () => {
  const launch = resolveWorkerLaunchParams({
    agent: 'codex', alias: 'anthropic-oauth', model: 'gpt-5', token: fakeToken(), proxyPort: 3459,
    briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/worker-reports/abc-123.md',
  });
  const prefix = [
    'exec', '--skip-git-repo-check', '--json', '-s', 'workspace-write',
    '--add-dir', '/tmp/worker-reports',
    '--output-last-message', '/tmp/worker-reports/abc-123.last.md',
    '-c', 'mcp_servers={}',
    '--disable', 'apps',
    // The fixed multi-agent deny sits next to the apps diet.
    '--disable', 'multi_agent', '--disable', 'multi_agent_v2',
    '-c', 'allow_symlinked_codex_home=true',
  ];
  assert.deepEqual(launch.args.slice(0, prefix.length), prefix);
  assert.equal(launch.cmd, 'codex');

  // Each new flag appears exactly once.
  assert.equal(launch.args.filter((a) => a === '--add-dir').length, 1);
  assert.equal(launch.args.filter((a) => a === '--output-last-message').length, 1);
  assert.equal(launch.args.filter((a) => a === 'mcp_servers={}').length, 1);
  // The built-in codex_apps connector server (254 tool defs) is off for a worker.
  assert.equal(launch.args[launch.args.indexOf('--disable') + 1], 'apps');
  // Both multi-agent disables present (exactly once each) with the worker-leaf rule.
  assert.equal(launch.args.filter((a) => a === 'multi_agent').length, 1);
  assert.equal(launch.args.filter((a) => a === 'multi_agent_v2').length, 1);
  assert.equal(launch.args.filter((a) => a === '--disable').length, 3);

  assert.ok(!launch.args.includes('--strict-mcp-config'));
  assert.ok(!launch.args.includes('--mcp-config'));
  assert.ok(!launch.args.includes('--setting-sources'));
  assert.ok(!launch.args.includes('--effort'));
  assert.ok(!launch.args.includes('--bare'));
});
test('effort "max" is rejected with a TypeError', () => {
  assert.throws(() => resolveWorkerLaunchParams({ ...BASE_OPTS, effort: 'max' }), TypeError);
});
test('a codex-cli worker with modelCatalogPath places -c model_catalog_json after approval_policy and before -m', () => {
  const withCatalog = resolveWorkerLaunchParams({ ...CODEX_CATALOG_OPTS, modelCatalogPath: '/tmp/worker-reports/abc-123.codex-models.json' });
  const approval = withCatalog.args.indexOf('approval_policy="never"');
  const catalog = withCatalog.args.indexOf('model_catalog_json="/tmp/worker-reports/abc-123.codex-models.json"');
  const model = withCatalog.args.indexOf('-m');
  assert.ok(approval > -1 && catalog > -1 && model > -1, 'all three markers present');
  assert.equal(catalog, approval + 2, 'the -c/model_catalog_json pair sits directly after approval_policy');
  assert.equal(withCatalog.args[catalog - 1], '-c', 'the catalog value is preceded by -c');
  assert.ok(catalog < model, 'placed before -m');
  assert.equal(withCatalog.args[model + 1], 'deepseek-v4p1-flash');
  assert.equal(withCatalog.args.filter((a) => a === 'model_catalog_json="/tmp/worker-reports/abc-123.codex-models.json"').length, 1);
});
test('without modelCatalogPath the codex argv is byte-identical to today', () => {
  const absent = resolveWorkerLaunchParams({ ...CODEX_CATALOG_OPTS });
  const explicitNull = resolveWorkerLaunchParams({ ...CODEX_CATALOG_OPTS, modelCatalogPath: null });
  assert.deepEqual(absent.args, explicitNull.args);
  assert.ok(!absent.args.some((a) => String(a).startsWith('model_catalog_json=')));
});
test('a relative modelCatalogPath throws TypeError', () => {
  assert.throws(
    () => resolveWorkerLaunchParams({ ...CODEX_CATALOG_OPTS, modelCatalogPath: 'relative/catalog.json' }),
    (err) => err instanceof TypeError && /must be absolute/.test(err.message),
  );
});
test('Claude continuation argv resumes the same provider session and sends only the correction prompt', () => {
  const launch = resolveWorkerLaunchParams({ ...BASE_OPTS, resumeSessionId: 'provider-session', prompt: 'fix the lint' });
  assert.equal(launch.args[0], '-p');
  assert.deepEqual(launch.args.slice(1, 3), ['--resume', 'provider-session']);
  assert.equal(launch.args.at(-1), 'fix the lint');
  assert.ok(!launch.args.at(-1).includes('implementation worker'));
});
test('Codex continuation keeps exec options before resume subcommand and targets the provider thread', () => {
  const launch = resolveWorkerLaunchParams({
    agent: 'codex', alias: 'route-x', model: 'model-x', token: fakeToken(), proxyPort: 3459,
    briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/worker-reports/id.md',
    resumeSessionId: 'thread-provider-id', prompt: 'fix the failing assertion',
  });
  const resumeAt = launch.args.indexOf('resume');
  assert.ok(resumeAt > launch.args.indexOf('--disable'));
  assert.deepEqual(launch.args.slice(resumeAt), ['resume', 'thread-provider-id', 'fix the failing assertion']);
  assert.equal(launch.args[0], 'exec');
});
// The worker prompt tells the worker the
// workspace is shared, right after the work-only-inside line -- byte-for-byte the sentence
// the module pins, so two workers (or the lead) editing the same tree re-read before writing.
test('the worker prompt says the workspace is shared, right after the work-only-inside line', () => {
  const { buildWorkerPrompt } = require('../lib/create/resolve-launch-params');
  const prompt = buildWorkerPrompt({ briefPath: '/tmp/brief.md', cwd: '/tmp/proj', reportPath: '/tmp/report.md' });
  const shared = 'You are not alone in this workspace: your lead and other workers may edit files here at the same time. Edit only the files your brief assigns you, and re-read a file before changing it if it may have moved.';
  const lines = prompt.split('\n');
  const sharedAt = lines.indexOf(shared);
  assert.ok(sharedAt > 0, 'the shared-workspace sentence must appear verbatim in the prompt');
  assert.equal(lines[sharedAt - 1], 'Work only inside /tmp/proj. Implement the scoped change and run the focused tests named in the brief.', 'it sits directly after the work-only-inside line');
  // The same sentence reaches the spawned argv through the default prompt.
  const launch = resolveWorkerLaunchParams(BASE_OPTS);
  assert.ok(launch.args.at(-1).includes(shared), 'the default worker argv prompt carries the sentence');
});
// A worker whose --setting-sources omits `user` carries the user's cleanupPeriodDays.
test('Claude worker argv: cleanupPeriodDays is passed via --settings when user settings are not loaded', () => {
  const launch = resolveWorkerLaunchParams({ ...BASE_OPTS, cleanupPeriodDays: 99999 });
  const i = launch.args.indexOf('--settings');
  assert.ok(i > 0);
  assert.equal(launch.args[i + 1], JSON.stringify({ cleanupPeriodDays: 99999, ...GUARD_PERMISSIONS }));
  assert.equal(launch.args.filter((a) => a === '--settings').length, 1);
});
// The earlier "no --settings" outcome is inverted: a worker now
// ALWAYS carries exactly one --settings (so resolveCreateLaunchParams never injects the CTM
// PreToolUse approval hook). The JSON carries only the secret-read guard when cleanupPeriodDays is
// unset, and stays the same when the user settings scope is loaded (the user's own value applies;
// no worker override).
test('Claude worker argv: --settings is always present, guard-only when unset or user settings are loaded', () => {
  for (const launch of [
    resolveWorkerLaunchParams(BASE_OPTS),
    resolveWorkerLaunchParams({ ...BASE_OPTS, settingSources: ['user', 'project', 'local'], cleanupPeriodDays: 99999 }),
  ]) {
    assert.equal(launch.args.filter((a) => a === '--settings').length, 1);
    assert.equal(launch.args[launch.args.indexOf('--settings') + 1], GUARD_SETTINGS_JSON);
    assert.equal(JSON.parse(launch.args[launch.args.indexOf('--settings') + 1]).cleanupPeriodDays, undefined);
  }
});
// The lead posture's argv bytes. A workspace-write
// lead adds the sandbox block to the ONE --settings JSON (still exactly one --settings, so
// the approval hook never reaches a worker), byte-exact: failIfUnavailable true,
// allowUnsandboxedCommands false, network.allowedDomains the lead's list (or []), and NEVER
// allowLocalBinding anywhere (on macOS it opens every localhost port, including primary CTM).
test('a workspace-write lead posture adds the byte-exact sandbox block to --settings; a none lead adds nothing', () => {
  const off = resolveWorkerLaunchParams({ ...BASE_OPTS, leadPosture: { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/lead' } });
  assert.equal(off.args.filter((a) => a === '--settings').length, 1);
  assert.equal(off.args[off.args.indexOf('--settings') + 1], sandboxSettingsJson({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, network: { allowedDomains: [] } }));
  const on = resolveWorkerLaunchParams({ ...BASE_OPTS, leadPosture: { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'on', allowedDomains: ['api.example.com'], cwd: '/lead' } });
  assert.equal(on.args[on.args.indexOf('--settings') + 1], sandboxSettingsJson({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, network: { allowedDomains: ['api.example.com'] } }));
  assert.equal(JSON.stringify(on.args).includes('allowLocalBinding'), false, 'never allowLocalBinding');
  // cleanupPeriodDays and the sandbox block coexist in the one JSON.
  const both = resolveWorkerLaunchParams({ ...BASE_OPTS, cleanupPeriodDays: 42, leadPosture: { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/lead' } });
  const settings = JSON.parse(both.args[both.args.indexOf('--settings') + 1]);
  assert.equal(settings.cleanupPeriodDays, 42);
  assert.deepEqual(settings.sandbox, { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, network: { allowedDomains: [] } });
  // A none (or danger-full-access) lead adds no sandbox key: the JSON is the guard alone.
  for (const sandbox of ['none', 'danger-full-access']) {
    const unchanged = resolveWorkerLaunchParams({ ...BASE_OPTS, leadPosture: { source: 'ctm_launch', sandbox, network: 'on', allowedDomains: null, cwd: '/lead' } });
    assert.equal(unchanged.args[unchanged.args.indexOf('--settings') + 1], GUARD_SETTINGS_JSON, `sandbox=${sandbox}: no sandbox key`);
  }
});
// The Codex worker gains the network_access -c override next to its existing args, and
// keeps its `-s workspace-write` (the override only says whether the network is allowed).
test('a Codex worker gains -c sandbox_workspace_write.network_access for a workspace-write lead; nothing for a none lead', () => {
  const codexBase = { agent: 'codex', alias: 'test-route', model: 'gpt-5', token: 'ctmw_' + '9'.repeat(32), proxyPort: 3459, briefPath: '/tmp/b.md', cwd: '/tmp/p', reportPath: '/tmp/r.md' };
  const off = resolveWorkerLaunchParams({ ...codexBase, leadPosture: { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/lead' } });
  const offAt = off.args.indexOf('sandbox_workspace_write.network_access=false');
  assert.ok(offAt > 0, off.args.join(' '));
  assert.equal(off.args[offAt - 1], '-c');
  assert.ok(off.args.includes('workspace-write'), '-s workspace-write stays');
  const on = resolveWorkerLaunchParams({ ...codexBase, leadPosture: { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'on', allowedDomains: [], cwd: '/lead' } });
  const onAt = on.args.indexOf('sandbox_workspace_write.network_access=true');
  assert.ok(onAt > 0, on.args.join(' '));
  assert.equal(on.args[onAt - 1], '-c');
  const unchanged = resolveWorkerLaunchParams({ ...codexBase, leadPosture: { source: 'ctm_launch', sandbox: 'none', network: 'on', allowedDomains: null, cwd: '/lead' } });
  assert.equal(unchanged.args.some((a) => String(a).startsWith('sandbox_workspace_write.network_access')), false, 'no override for a none lead');
});
test('resolveExecutionProfile: no rung defines anything -> baseline values and sources', () => {
  const r = resolveExecutionProfile({ harness: 'claude-code' });
  assert.deepEqual(r.values, BASELINE);
  assert.ok(Object.values(r.sources).every((v) => v === 'baseline'));
  assert.equal(r.extension, undefined);
  assert.equal(r.base, undefined);
  assert.equal(r.profile, null);
  assert.equal(r.turnEnforcement, 'cli');
});
test('resolveExecutionProfile: request > profile > project > baseline per field; null is not defined', () => {
  const r = resolveExecutionProfile({
    request: { maxTurns: 30, deadlineMs: null },
    routeProfile: { max_turns: 90, deadline_ms: 100000, max_provider_requests: 150, source: 'operator', revision: 3 },
    projectConfig: { maxTurns: 45, maxOutputTokensTotal: 1000, deadlineMs: 5 },
    harness: 'claude-code',
  });
  assert.deepEqual(r.sources, { maxTurns: 'request', maxProviderRequests: 'request', maxOutputTokensTotal: 'project', deadlineMs: 'profile', noProgressTerminalTurns: 'baseline' });
  assert.equal(r.values.maxTurns, 30);
  assert.equal(r.values.maxProviderRequests, 30); // the request's step budget is also its request budget
  assert.deepEqual(r.profile, { source: 'operator', revision: 3 });
});
test('resolveExecutionProfile: invalid defined values throw naming field and rung; claude no longer needs requests >= turns', () => {
  for (const bad of [0, -1, '60', 1.5, NaN, Infinity]) {
    assert.throws(() => resolveExecutionProfile({ request: { maxTurns: bad }, harness: 'claude-code' }), { name: 'TypeError', message: 'execution profile: maxTurns invalid at request' });
  }
  assert.throws(() => resolveExecutionProfile({ routeProfile: { max_turns: -1 }, harness: 'claude-code' }), /maxTurns invalid at profile/);
  assert.throws(() => resolveExecutionProfile({ projectConfig: { deadlineMs: 0 }, harness: 'claude-code' }), /deadlineMs invalid at project/);
  assert.doesNotThrow(() => resolveExecutionProfile({ routeProfile: { max_turns: 200, max_provider_requests: 128 }, harness: 'claude-code' }));
});
test('resolveExecutionProfile: codex baseline keeps 128 provider requests (no clamp to turns) and enforces turns at the proxy', () => {
  const r = resolveExecutionProfile({ harness: 'codex-cli', proxied: true });
  assert.equal(r.values.maxProviderRequests, 128);
  assert.equal(r.values.maxTurns, 60);
  assert.equal(r.turnEnforcement, 'proxy');
  assert.equal(resolveExecutionProfile({ harness: 'claude-code' }).turnEnforcement, 'cli');
  assert.equal(resolveExecutionProfile({ harness: 'claude-code', proxied: true }).turnEnforcement, 'proxy');
  assert.deepEqual(policyFromValues(r.values), { revision: 'exec-profile-v1', maxProviderRequests: 128, maxOutputTokensTotal: 256000, maxOutputTokensPerRequest: 64000, maxConsecutiveTruncationsNoAction: 2, deadlineMs: 1800000 });
});
test('resolveExecutionProfile: a request max_turns without max_provider_requests also supplies the request budget', () => {
  const r = resolveExecutionProfile({ request: { maxTurns: 90 }, routeProfile: { max_provider_requests: 150 }, harness: 'claude-code', proxied: true });
  assert.equal(r.values.maxTurns, 90);
  assert.equal(r.values.maxProviderRequests, 90);
  assert.equal(r.sources.maxProviderRequests, 'request');
  const explicit = resolveExecutionProfile({ request: { maxTurns: 90, maxProviderRequests: 40 }, harness: 'claude-code' });
  assert.equal(explicit.values.maxProviderRequests, 40);
});
test('cliMaxTurns: proxied = requests x lease ceiling (1024); proxyless = stored maxTurns (60); argv carries it', () => {
  assert.equal(cliMaxTurns(BASELINE, true), 1024);
  assert.equal(cliMaxTurns(BASELINE, false), 60);
  const proxied = resolveWorkerLaunchParams({ ...BASE_OPTS, alias: 'glm', maxTurns: cliMaxTurns(BASELINE, true), workerProfile: 'implementation' });
  assert.equal(proxied.args[proxied.args.indexOf('--max-turns') + 1], '1024');
  const proxyless = resolveWorkerLaunchParams({ ...BASE_OPTS, maxTurns: cliMaxTurns(BASELINE, false) });
  assert.equal(proxyless.args[proxyless.args.indexOf('--max-turns') + 1], '60');
});
test('buildRoute copies execution_profiles and max_output_tokens_facts (plain objects only)', () => {
  const { buildRoute } = require('../lib/model-proxy/routes');
  const row = {
    id: 'r1', base_url: 'https://x.example/v1', upstream_apis: ['anthropic-messages'], headers: {},
    reasoning_params: { low: {}, medium: {}, xhigh: {}, off: {} },
    execution_profiles: { m: { 'claude-code': { max_turns: 9 } } }, max_output_tokens_facts: { m: 4096 },
  };
  const built = buildRoute(row);
  assert.deepEqual(built.executionProfiles, row.execution_profiles);
  assert.notEqual(built.executionProfiles, row.execution_profiles);
  assert.deepEqual(built.maxOutputTokensFacts, { m: 4096 });
  const bare = buildRoute({ ...row, execution_profiles: 'x', max_output_tokens_facts: undefined });
  assert.deepEqual([bare.executionProfiles, bare.maxOutputTokensFacts], [{}, {}]);
});
describe('worker-profile-calibrate', () => {
  test('percentile is nearest-rank on sorted values', () => {
    assert.equal(calibrate.percentile([25, 6, 14, 14], 50), 14);
    assert.equal(calibrate.percentile([25, 6, 14, 14], 95), 25);
    assert.equal(calibrate.percentile([], 95), null);
  });

  const km = (spec) => spec.map(([T, event]) => ({ T, event }));
  const prop = (spec, opts) => calibrate.proposeProfile({ samples: km(spec), n_excluded: 0 }, opts);

  test('kaplanMeier reference case: {1e,2c,3e,4e,5c}', () => {
    const { table, quantile } = calibrate.kaplanMeier(km([[1, 1], [2, 0], [3, 1], [4, 1], [5, 0]]));
    const S = Object.fromEntries(table.map((r) => [r.t, r.S]));
    assert.ok(Math.abs(S[1] - 0.8) < 1e-9);
    assert.ok(Math.abs(S[3] - 0.8 * (2 / 3)) < 1e-9);
    assert.ok(Math.abs(S[4] - 0.8 * (2 / 3) * 0.5) < 1e-9);
    assert.deepEqual(table.map((r) => r.atRisk), [5, 4, 3, 2, 1]);
    assert.equal(quantile(0.5), 4);
    assert.equal(quantile(0.9), null, 'largest observation censored: the curve never reaches 0.1');
  });

  test('kaplanMeier ties: events are processed before censorings at the same t', () => {
    const { table } = calibrate.kaplanMeier(km([[10, 1], [10, 0], [20, 1]]));
    assert.deepEqual(table.map((r) => [r.t, r.atRisk, r.events, r.censored]), [[10, 3, 1, 1], [20, 1, 1, 0]]);
    assert.ok(Math.abs(table[0].S - 2 / 3) < 1e-9);
    assert.equal(table[1].S, 0);
  });

  // T is provider requests per task; the proposed BASE lease is half the KM p90
  // (clamp 128..2500) so a p90 task fits within lease 2 of 4.
  test("an example-model-shaped task sample (q90 108 requests) -> base ceil(108/2)=54 floors at 128; tool_version 3", () => {
    const r = prop([[60, 0], [60, 0], [86, 1], [108, 1], [40, 0], [6, 1]]);
    assert.equal(r.evidence.n, 6);
    assert.equal(r.evidence.n_censored, 3);
    assert.equal(r.evidence.quantile, 108);
    assert.equal(r.evidence.reason, 'quantile');
    assert.equal(r.evidence.rule, "R''");
    assert.equal(r.evidence.tool_version, 3);
    assert.equal(r.evidence.unit, 'request');
    assert.ok(!('headroom' in r.evidence));
    assert.equal(r.evidence.km[r.evidence.km.length - 1].S, 0);
    assert.equal(r.profile.max_provider_requests, 128);
    assert.equal(r.profile.max_turns, 60, 'max_turns survives only for the store CHECK (max_provider_requests >= max_turns)');
  });

  // Hand computation. T = 30, 45, 60, 90 events; 120, 160 censored (provider_request_budget). n = 6.
  //   t=30 atRisk 6 S = 5/6 ; t=45 atRisk 5 S = 5/6*4/5 = 2/3 ; t=60 atRisk 4 S = 1/2 ; t=90 atRisk 3 S = 1/3 ;
  //   t=120, t=160 censored only, S stays 1/3. S never reaches 1 - 0.90 = 0.1 -> the p90 is UNDEFINED, so the
  //   proposal doubles the current base (default 128) -> 256 with reason quantile_undefined_censored.
  const SAMPLES = [[30, 1], [45, 1], [60, 1], [90, 1], [120, 0], [160, 0]].map(([T, event], i) => ({ T, event, wallMs: 600000 * (i + 1), outputTokens: 100000 * (i + 1), stopCode: event ? '' : 'provider_request_budget' }));
  test('30/45/60/90 events + 120/160 censored -> KM p90 undefined -> base doubles 128 -> 256 (quantile_undefined_censored)', () => {
    const r = calibrate.proposeProfile({ samples: SAMPLES, n_excluded: 0 });
    assert.deepEqual(r.evidence.km.map((x) => Number(x.S.toFixed(4))), [0.8333, 0.6667, 0.5, 0.3333, 0.3333, 0.3333]);
    assert.equal(r.evidence.quantile, null);
    assert.equal(r.evidence.reason, 'quantile_undefined_censored');
    assert.equal(r.profile.max_provider_requests, 256);
    assert.equal(r.profile.max_turns, 60);
    // censored T must be >= the base to count as request-bound, so the ceiling case lifts the censored T above 2000
    const HIGH_SAMPLES = SAMPLES.map((x) => (x.event ? x : { ...x, T: x.T * 20 }));
    const grown = calibrate.proposeProfile({ samples: HIGH_SAMPLES }, { current: { max_provider_requests: 2000, max_turns: 300 } });
    assert.equal(grown.profile.max_provider_requests, 2500, 'doubling stops at the 2500 ceiling');
    assert.equal(grown.profile.max_turns, 300);
    const small = calibrate.proposeProfile({ samples: SAMPLES }, { current: { max_provider_requests: 20, max_turns: 60 } });
    assert.equal(small.profile.max_provider_requests, 40, 'the undefined-quantile doubling is not floored');
    assert.equal(small.profile.max_turns, 40, 'max_turns never exceeds max_provider_requests');
  });

  // Fallback only doubles when a censored task was stopped by a request-cap code.
  const withStops = (codes) => SAMPLES.map((x) => (x.event ? x : { ...x, stopCode: codes.shift() }));
  const atOrAbove = (samples, T) => samples.map((x) => (x.event ? x : { ...x, T: Math.max(x.T, T) }));
  test('censored tasks stopped by deadline/output budget keep the current base (quantile_undefined_not_request_bound)', () => {
    const samples = withStops(['worker_deadline_exceeded', 'provider_output_budget']);
    const r = calibrate.proposeProfile({ samples, n_excluded: 0 }, { current: { max_provider_requests: 324, max_turns: 162 } });
    assert.equal(r.evidence.quantile, null);
    assert.equal(r.evidence.reason, 'quantile_undefined_not_request_bound');
    assert.equal(r.profile.max_provider_requests, 324);
    const none = calibrate.proposeProfile({ samples: withStops(['worker_deadline_exceeded', 'provider_output_budget']), n_excluded: 0 });
    assert.equal(none.profile.max_provider_requests, 128);
    assert.equal(none.evidence.reason, 'quantile_undefined_not_request_bound');
  });
  test('one request-cap censored task among deadline-stopped ones still doubles', () => {
    const cur = { current: { max_provider_requests: 324, max_turns: 162 } };
    const r = calibrate.proposeProfile({ samples: atOrAbove(withStops(['worker_deadline_exceeded', 'error_max_turns']), 324), n_excluded: 0 }, cur);
    assert.equal(r.evidence.reason, 'quantile_undefined_censored');
    assert.equal(r.profile.max_provider_requests, 648);
    // an error_max_turns stop BELOW the base (old turn cap) says nothing about the request base
    const low = calibrate.proposeProfile({ samples: withStops(['worker_deadline_exceeded', 'error_max_turns']), n_excluded: 0 }, cur);
    assert.equal(low.evidence.reason, 'quantile_undefined_not_request_bound');
    assert.equal(low.profile.max_provider_requests, 324);
  });
  test('summarizeGroup carries the last generation terminalCode into samples as stopCode', () => {
    const task = (id, T, event, codes) => ({ id, model: 'm', harness: 'claude-code', unit: 'request', T, event, excluded: null,
      evidence: 'ledger', createdAt: `2026-10-01T00:00:0${id}.000Z`, currentMaxTurns: 60, currentMaxProviderRequests: null, wallMs: null, outputTokens: null,
      requestDurationP50Ms: null, requestDurationSumMs: 0, requestDurationCount: 0,
      generations: codes.map((terminalCode) => ({ terminalCode })) });
    const g = calibrate.summarizeGroup('m', 'claude-code', [task('1', 40, 1, ['x', '']), task('2', 50, 0, ['provider_request_budget', 'worker_deadline_exceeded']), task('3', 60, 0, []), { ...task('4', 70, 0, []), generations: undefined }]);
    assert.deepEqual(g.samples.map((s) => s.stopCode), ['', 'worker_deadline_exceeded', '', '']);
  });

  // Quantile case. T = 100, 150, 200, 300 events; 350 censored; 400 event. n = 6.
  //   t=100 S = 5/6 ; 150 S = 2/3 ; 200 S = 1/2 ; 300 S = 1/3 ; 350 censored (atRisk 2 -> 1), S stays 1/3 ;
  //   t=400 atRisk 1 event -> S = 0 <= 0.1 -> q90 = 400 -> base ceil(400/2) = 200.
  //   Event wall ms p90 (nearest rank of 5) = 9,000,000 -> wallTerm 4,500,000 (inside 1.8M..5.4M) -> 'wall_p90'.
  //   Event output tokens p90 (nearest rank of 5) = 1,200,000 -> ceil/2 = 600,000.
  const Q400 = [[100, 1, 1800000, 200000], [150, 1, 3600000, 400000], [200, 1, 5400000, 600000], [300, 1, 7200000, 800000], [350, 0, 9999999, 99999999], [400, 1, 9000000, 1200000]]
    .map(([T, event, wallMs, outputTokens]) => ({ T, event, wallMs, outputTokens }));
  test('KM p90 400 requests -> base 200, deadline half the event wall p90, output tokens half the event p90', () => {
    const r = calibrate.proposeProfile({ samples: Q400, n_excluded: 0 });
    assert.equal(r.evidence.quantile, 400);
    assert.equal(r.evidence.reason, 'quantile');
    assert.deepEqual(r.profile, { max_turns: 60, max_provider_requests: 200, max_output_tokens_total: 600000, deadline_ms: 4500000, no_progress_terminal_turns: 40 });
    assert.equal(r.evidence.deadline_reason, 'wall_p90');
    assert.equal(r.evidence.out_p90, 1200000);
    assert.equal(r.evidence.unit, 'request');
  });

  test('base clamps to 128..2500; fewer than minTasks -> null; output tokens default 256000; wall p90 sets a half-p90 deadline capped at 90 min', () => {
    assert.equal(prop([30, 40, 45, 50, 55, 60, 70, 90].map((T) => [T, 1])).profile.max_provider_requests, 128);
    assert.equal(prop([[10, 1], [20, 1], [30, 1], [40, 1]]), null);
    assert.equal(prop([[1000, 1], [2000, 1], [3000, 1], [4000, 1], [9000, 1]]).profile.max_provider_requests, 2500, 'ceil(9000/2) clamps to 2500');
    assert.equal(prop([[400, 1], [500, 1], [600, 1], [700, 1], [800, 1]]).profile.max_provider_requests, 400);
    assert.equal(prop([[400, 1], [500, 1], [600, 1], [700, 1], [800, 1]]).profile.max_output_tokens_total, 256000, 'no output evidence -> baseline');
    const slow = calibrate.proposeProfile({ samples: [30, 31, 32, 33, 34].map((T) => ({ T, event: 1, wallMs: 7200000 })) });
    assert.equal(slow.profile.deadline_ms, 3600000);
    const huge = calibrate.proposeProfile({ samples: [30, 31, 32, 33, 34].map((T) => ({ T, event: 1, wallMs: 99999999 })) });
    assert.equal(huge.profile.deadline_ms, 5400000);
    const heavy = calibrate.proposeProfile({ samples: [30, 31, 32, 33, 34].map((T) => ({ T, event: 1, outputTokens: 9000000 })) });
    assert.equal(heavy.profile.max_output_tokens_total, 2500000);
  });

  // The deadline must also fit the request budget at the measured mean request latency, so a
  // model with no successful task (wall p90 undefined) still gets a reachable deadline.
  const SAMPLE_SPEC = [[60, 0], [60, 0], [86, 1], [108, 1], [40, 0], [6, 1]];
  const propLat = (meanRequestMs, latencySamples) => calibrate.proposeProfile({
    samples: km(SAMPLE_SPEC), n_excluded: 0, mean_request_ms: meanRequestMs, latency_samples: latencySamples,
  });

  test("example-model shape (base 128, mean request 24 s, 60 samples, no event wall time) -> deadline 128*24000 = 3,072,000 (request_budget_latency)", () => {
    const r = propLat(24000, 60);
    assert.equal(r.profile.max_provider_requests, 128);
    assert.equal(r.profile.deadline_ms, 3072000);
    assert.equal(r.evidence.deadline_reason, 'request_budget_latency');
    assert.equal(r.evidence.mean_request_ms, 24000);
    assert.equal(r.evidence.latency_samples, 60);
  });

  test('49 latency samples is under MIN_LATENCY_SAMPLES -> baseline deadline', () => {
    const r = propLat(24000, 49);
    assert.equal(r.profile.deadline_ms, 1800000);
    assert.equal(r.evidence.deadline_reason, 'baseline');
    assert.equal(r.evidence.mean_request_ms, 24000);
    assert.equal(r.evidence.latency_samples, 49);
  });

  test('mean request 200 s with 60 samples -> deadline capped at 5,400,000', () => {
    const r = propLat(200000, 60);
    assert.equal(r.profile.deadline_ms, 5400000);
    assert.equal(r.evidence.deadline_reason, 'request_budget_latency');
  });

  test("summarizeGroup: the newest launch recipe's maxProviderRequests 256 with an undefined quantile proposes 512", () => {
    const task = (id, T, event, over = {}) => ({ id, model: 'zai/glm-5.3', harness: 'claude-code', unit: 'request', T, event, excluded: null,
      generations: [{ terminalCode: event ? '' : 'provider_request_budget' }], evidence: 'ledger', createdAt: `2026-10-01T00:00:0${id}.000Z`, currentMaxTurns: 60, currentMaxProviderRequests: null, wallMs: null, outputTokens: null,
      requestDurationP50Ms: null, requestDurationSumMs: 0, requestDurationCount: 0, ...over });
    const tasks = [task('1', 40, 1), task('2', 50, 1), task('3', 300, 0), task('4', 300, 0), task('5', 300, 0, { currentMaxProviderRequests: 256 })];
    const g = calibrate.summarizeGroup('zai/glm-5.3', 'claude-code', tasks);
    assert.equal(g.current_max_provider_requests, 256);
    assert.equal(g.evidence.current_max_provider_requests, 256);
    assert.equal(g.evidence.reason, 'quantile_undefined_censored');
    assert.equal(g.proposal.max_provider_requests, 512);
    const none = calibrate.summarizeGroup('zai/glm-5.3', 'claude-code', tasks.map((t) => ({ ...t, currentMaxProviderRequests: null })));
    assert.equal(none.proposal.max_provider_requests, 256);
    const parsed = (launch) => calibrate.describeTask({ ctm_session_id: 'x', agent: 'claude', created_at: '2026-10-01T00:00:00.000Z', generation: 1, launch_json: JSON.stringify(launch), runtime_json: '{}' }, {}).currentMaxProviderRequests;
    assert.equal(parsed({ executionProfile: { values: { maxProviderRequests: 256 } }, requestPolicy: { maxProviderRequests: 99 } }), 256);
    assert.equal(parsed({ requestPolicy: { maxProviderRequests: 99 } }), 99);
    assert.equal(parsed({ requestPolicy: { maxProviderRequests: 0 } }), null);
  });

  test('summarizeGroup means request latency over ALL tasks, excluded ones included', () => {
    const task = (id, over = {}) => ({ id, model: 'zai/glm-5.3', harness: 'claude-code', unit: 'turn', T: 10, event: 1, excluded: null,
      evidence: 'ledger', createdAt: '2026-10-01T00:00:00.000Z', currentMaxTurns: 60, wallMs: null, requestDurationP50Ms: null,
      requestDurationSumMs: 0, requestDurationCount: 0, ...over });
    const g = calibrate.summarizeGroup('zai/glm-5.3', 'claude-code', [
      task('w-a', { requestDurationSumMs: 3000, requestDurationCount: 1 }),
      task('w-b', { requestDurationSumMs: 9000, requestDurationCount: 2, excluded: 'quota' }),
    ]);
    assert.equal(g.mean_request_ms, 4000);
    assert.equal(g.latency_samples, 3);
  });

  const row = (over = {}) => ({ ctm_session_id: 'w1', agent: 'claude', model: 'zai/glm-5.3', created_at: '2026-10-01T00:00:00.000Z', terminal_at: '2026-10-01T00:10:00.000Z',
    terminal_status: 'report_ready', failure_json: '', generation: 1, launch_json: JSON.stringify({ model: 'zai/glm-5.3', harness: 'claude-code' }), runtime_json: JSON.stringify({ turns: 10 }), ...over });
  const term = (generation, over = {}) => ({ v: 1, type: 'terminal', generation, at: 1, unit: 'turn', turns: 10, providerRequests: 11, outputTokens: 100, durationMs: 1000,
    status: 'report_ready', failureClass: '', terminalCode: '', extension: 1, ...over });

  test('describeTask: three generations from terminal records sum provider requests to T and end as an event; a late record after the terminal is ignored', () => {
    const t = calibrate.describeTask(row({ generation: 3 }), {
      1: [term(1, { turns: 40, providerRequests: 40, status: 'failed', failureClass: 'budget', terminalCode: 'worker_no_verified_write_action' })],
      2: [term(2, { turns: 60, providerRequests: 60, status: 'failed', failureClass: 'budget', terminalCode: 'error_max_turns' })],
      3: [{ type: 'complete', durationMs: 5 }, term(3, { turns: 8, providerRequests: 8 }), { type: 'complete', durationMs: 999999 }],
    });
    assert.equal(t.T, 108);
    assert.equal(t.event, 1);
    assert.equal(t.evidence, 'ledger');
    assert.equal(t.generations.length, 3);
    assert.equal(t.requestDurationP50Ms, 5);
    assert.equal(t.wallMs, 3000);
  });

  test('describeTask: budget stop is censored (turns are the fallback when no request count was recorded); runtime.generations and live row fill missing journals; gaps are reconstructed', () => {
    const runtime = { turns: 60, generations: [{ generation: 1, turns: 40, terminalStatus: 'failed', failureClass: 'budget', terminalCode: 'worker_no_verified_write_action' }] };
    const t = calibrate.describeTask(row({ generation: 2, terminal_status: 'failed', failure_json: JSON.stringify({ class: 'budget', code: 'error_max_turns' }), runtime_json: JSON.stringify(runtime) }), {});
    assert.equal(t.T, 100);
    assert.equal(t.event, 0);
    assert.deepEqual(t.generations.map((g) => g.source), ['runtime_generations', 'row']);
    assert.equal(t.evidence, 'reconstructed');
    const gap = calibrate.describeTask(row({ generation: 2 }), { 2: [term(2, { turns: 6, providerRequests: 6 })] });
    assert.equal(gap.T, 6);
    assert.equal(gap.evidence, 'reconstructed');
    assert.equal(gap.generations.length, 1);
  });

  test('describeTask: exclusions and codex unit', () => {
    const ex = (over) => calibrate.describeTask(row(over), {}).excluded;
    assert.equal(ex({ terminal_status: 'failed', failure_json: JSON.stringify({ class: 'quota', code: 'x' }) }), 'quota');
    assert.equal(ex({ terminal_status: 'failed', failure_json: JSON.stringify({ class: 'transient', code: 'x' }) }), 'transient');
    assert.equal(ex({ terminal_status: 'failed', failure_json: JSON.stringify({ class: 'terminal', code: 'http_401' }) }), 'auth');
    assert.equal(ex({ terminal_status: 'failed', failure_json: JSON.stringify({ code: 'worker_repeated_action' }) }), 'repeated_action');
    assert.equal(ex({ terminal_status: '' }), 'running');
    assert.equal(ex({ runtime_json: '{}' }), 'no_evidence');
    const codex = calibrate.describeTask(row({ agent: 'codex', launch_json: '{}', runtime_json: JSON.stringify({ turns: 3, requestBudget: { requestCount: 17 } }) }), {});
    assert.equal(codex.unit, 'request');
    assert.equal(codex.T, 17);
  });

  test('a codex task and a claude task with the same request counts get the same T, whatever turns say', () => {
    const runtime = JSON.stringify({ turns: 3, requestBudget: { requestCount: 17 } });
    const claude = calibrate.describeTask(row({ runtime_json: runtime }), {});
    const codex = calibrate.describeTask(row({ agent: 'codex', launch_json: '{}', runtime_json: runtime }), {});
    assert.equal(claude.harness, 'claude-code');
    assert.equal(codex.harness, 'codex-cli');
    assert.equal(claude.T, 17);
    assert.equal(codex.T, claude.T);
    assert.equal(claude.unit, codex.unit);
    const journals = { 1: [term(1, { turns: 3, providerRequests: 9 })] };
    assert.equal(calibrate.describeTask(row({}), journals).T, 9);
    assert.equal(calibrate.describeTask(row({ agent: 'codex', launch_json: '{}' }), journals).T, 9);
    assert.equal(calibrate.describeTask(row({ runtime_json: JSON.stringify({ turns: 12 }) }), {}).T, 12, 'turns only when no request count was recorded');
  });

  test('worker_no_verified_write_action is not a size cap -> a task that ends on it is excluded, never censored', () => {
    const stop = calibrate.describeTask(row({ terminal_status: 'failed', failure_json: JSON.stringify({ class: 'budget', code: 'worker_no_verified_write_action' }) }), {});
    assert.equal(stop.event, null);
    assert.equal(stop.excluded, 'other_failure');
    const cap = calibrate.describeTask(row({ terminal_status: 'failed', failure_json: JSON.stringify({ class: 'budget', code: 'provider_request_budget' }) }), {});
    assert.equal(cap.event, 0, 'a real cap stop stays right-censored');
  });

  // ── CTM's bounded finalization asks a generation for one final report
  // INSIDE its existing allowance, so that report may be complete OR partial. Without a task oracle
  // neither completion nor right-censoring is proven by its presence: a task whose LAST generation
  // entered finalizing is excluded from the completion curve, with its measured T/counts/latency kept. ──
  const finalizingAdmit = (generation, requestId) => ({ v: 4, type: 'admit', generation, requestId, phase: 'finalizing' });

  test('a bounded finalization report (finalizing admit + report_ready terminal) is excluded, never counted as completion', () => {
    const t = calibrate.describeTask(row({ generation: 1 }), { 1: [
      finalizingAdmit(1, '1-1'),
      { v: 4, type: 'complete', generation: 1, requestId: '1-1', outputTokens: 1, durationMs: 1 },
      term(1, { status: 'report_ready', terminalCode: '', providerRequests: 1, turns: 1 }),
    ] });
    assert.equal(t.event, null, 'a bounded report is not a task-completion event');
    assert.equal(t.excluded, 'bounded_finalization');
    assert.equal(t.T, 1, 'the measured request count is preserved, never fabricated from the unit-less stop');
    assert.equal(t.generations.length, 1);
  });

  test('the finalization-exhausted stop code alone is evidence (no journal phase and no runtime snapshot needed)', () => {
    const failure = { class: 'budget', code: 'worker_finalization_exhausted', budget: { kind: 'worker_finalization_exhausted', limit: null, used: null, unit: 'none' } };
    for (const terminal_status of ['report_ready', 'failed']) {
      const t = calibrate.describeTask(row({ terminal_status, failure_json: JSON.stringify(failure) }), {});
      assert.equal(t.event, null);
      assert.equal(t.excluded, 'bounded_finalization', terminal_status);
    }
  });

  test('a generation-matched finalizing runtime snapshot excludes a report that has no journal phase', () => {
    const runtime = JSON.stringify({ turns: 10, requestBudget: { generation: 1, phase: 'finalizing', requestCount: 10 } });
    const t = calibrate.describeTask(row({ terminal_status: 'report_ready', runtime_json: runtime }), {});
    assert.equal(t.event, null);
    assert.equal(t.excluded, 'bounded_finalization');
  });

  test('an EARLIER generation\'s finalization never suppresses a later ordinary report_ready (existing event-1 behaviour is retained)', () => {
    const journals = {
      1: [finalizingAdmit(1, '1-1'),
        { v: 4, type: 'complete', generation: 1, requestId: '1-1', outputTokens: 1, durationMs: 1 },
        term(1, { status: 'failed', failureClass: 'budget', terminalCode: 'worker_finalization_exhausted', providerRequests: 5, turns: 5 })],
      2: [{ v: 4, type: 'admit', generation: 2, requestId: '2-1' },
        { v: 4, type: 'complete', generation: 2, requestId: '2-1', outputTokens: 1, durationMs: 1 },
        term(2, { status: 'report_ready', terminalCode: '', providerRequests: 7, turns: 7 })],
    };
    const t = calibrate.describeTask(row({ generation: 2 }), journals);
    assert.equal(t.T, 12, 'both generations contribute their measured counts');
    assert.equal(t.event, 1, 'the LAST generation is an ordinary completion');
    assert.equal(t.excluded, null);
    // A stale runtime snapshot that still says generation 1 is finalizing does not speak for generation 2.
    const stale = calibrate.describeTask(row({ generation: 2, runtime_json: JSON.stringify({ turns: 10, requestBudget: { generation: 1, phase: 'finalizing' } }) }), journals);
    assert.equal(stale.event, 1);
    assert.equal(stale.excluded, null);
    const unidentified = calibrate.describeTask(row({ generation: 2, runtime_json: JSON.stringify({ requestBudget: { phase: 'finalizing' } }) }), journals);
    assert.equal(unidentified.event, 1, 'a snapshot without a generation cannot be attributed to the last generation');
    assert.equal(unidentified.excluded, null);
  });

  test('a protocol-incompatible stop beside a report file is a configuration failure, never task success', () => {
    const failure = { class: 'budget', code: 'worker_output_allowance_incompatible', budget: { kind: 'worker_output_allowance_incompatible', limit: null, used: null, unit: 'none' } };
    const withReport = calibrate.describeTask(row({ terminal_status: 'report_ready', failure_json: JSON.stringify(failure) }), {});
    assert.equal(withReport.event, null, 'a report file beside a configuration failure is not completion');
    assert.equal(withReport.excluded, 'other_failure');
    const withoutReport = calibrate.describeTask(row({ terminal_status: 'failed', failure_json: JSON.stringify(failure) }), {});
    assert.equal(withoutReport.event, null, 'the same stop without a report keeps its existing classification');
    assert.equal(withoutReport.excluded, 'other_failure');
  });

  // ── failure.budget.used is COUNT evidence only when its recorded UNIT says so. The unit
  // (failure.budget.unit, then the live requestBudget.stop.unit) decides; request/turn are counts,
  // ms/output_token/truncation/none are not, and neither is a unit nobody knows. Only a legacy row
  // with no unit at all falls back to the two codes that always meant a count. ──
  const budgetRow = (failure, runtime = {}, over = {}) => row({
    terminal_status: 'failed', failure_json: JSON.stringify(failure), runtime_json: JSON.stringify(runtime), ...over,
  });
  const firstGen = (failure, runtime, over) => calibrate.describeTask(budgetRow(failure, runtime, over), {}).generations[0];
  const launchWithTurns = (maxTurns) => JSON.stringify({ model: 'zai/glm-5.3', harness: 'claude-code', maxTurns });

  test('an absolute-lifetime stop whose budget unit is ms is NOT 86400000 provider requests (no counters -> null, never a fabricated count)', () => {
    const absolute = ({ class: 'budget', code: 'worker_absolute_deadline_exceeded', budget: { kind: 'worker_absolute_deadline_exceeded', limit: 86400000, used: 86400000, unit: 'ms' } });
    const task = calibrate.describeTask(budgetRow(absolute), {});
    assert.deepEqual([task.generations[0].turns, task.generations[0].providerRequests], [null, null], 'no generation count is invented from a millisecond reading');
    assert.equal(task.T, 0, 'T is the sum of the counts that were measured: none here');
    assert.equal(task.generations[0].terminalCode, 'worker_absolute_deadline_exceeded');
    assert.equal(task.excluded, 'other_failure', 'exclusion behaviour is unchanged: the stop stays out of the curve either way');
  });

  test('a future stop code with unit ms, an explicit none/truncation unit and an unrecognized unit are not count evidence either', () => {
    const shape = (code, unit) => ({ class: 'budget', code, budget: { kind: code, limit: 86400000, used: 86400000, unit } });
    assert.equal(firstGen(shape('worker_lifetime_budget', 'ms')).providerRequests, null, 'a stop code this tool has never seen is read by its unit, not its name');
    assert.equal(firstGen(shape('worker_clock_unavailable', 'none')).providerRequests, null);
    assert.equal(firstGen(shape('model_output_limit_exhausted', 'truncation')).providerRequests, null);
    assert.equal(firstGen(shape('provider_output_budget', 'output_token')).providerRequests, null);
    assert.equal(firstGen(shape('worker_absolute_deadline_exceeded', 'fortnight')).providerRequests, null, 'an unrecognized unit is never assumed to be a count');
    assert.equal(firstGen({ class: 'budget', code: 'worker_lifetime_budget', budget: { kind: 'worker_lifetime_budget', limit: 128, used: 42 } }).providerRequests, null, 'no unit and no legacy count meaning -> no count');
  });

  test('an explicit request/turn unit IS count evidence whatever the stop code; the failure block wins over the live stop unit', () => {
    const withUnit = (unit) => ({ class: 'budget', code: 'worker_absolute_deadline_exceeded', budget: { kind: 'worker_absolute_deadline_exceeded', limit: 128, used: 47, unit } });
    assert.equal(firstGen(withUnit('request')).providerRequests, 47, 'the unit says request even though the code is a deadline stop');
    assert.equal(firstGen(withUnit('turn')).providerRequests, 47);
    assert.equal(firstGen(withUnit('Request')).providerRequests, 47, 'a unit is matched case-insensitively');
    const noUnitOnFailure = { class: 'budget', code: 'worker_absolute_deadline_exceeded', budget: { kind: 'worker_absolute_deadline_exceeded', limit: 128, used: 47 } };
    const liveRequest = { requestBudget: { stop: { kind: 'worker_absolute_deadline_exceeded', unit: 'request', limit: 128, used: 47 } } };
    assert.equal(firstGen(noUnitOnFailure, liveRequest).providerRequests, 47, 'the live stop record supplies the unit when the failure block carries none');
    const conflict = { ...noUnitOnFailure, budget: { ...noUnitOnFailure.budget, unit: 'ms' } };
    assert.equal(firstGen(conflict, liveRequest).providerRequests, null, "the failure block's own unit wins over the live stop record");
  });

  test('a conflicting ms unit overrides a known count code (and error_max_turns loses its max_turns limit fallback)', () => {
    const requests = { class: 'budget', code: 'provider_request_budget', budget: { kind: 'provider_request_budget', limit: 128, used: 86400000, unit: 'ms' } };
    assert.equal(firstGen(requests).providerRequests, null, 'provider_request_budget with an ms unit is not 86400000 requests');
    const turns = { class: 'budget', code: 'error_max_turns', budget: { kind: 'error_max_turns', limit: 86400000, used: 86400000, unit: 'ms' } };
    const t = firstGen(turns, {}, { launch_json: launchWithTurns(60) });
    assert.deepEqual([t.turns, t.providerRequests], [null, null], 'a max_turns limit fallback does not survive a unit that says the reading is milliseconds');
  });

  test('a legacy row with no unit keeps the two known count codes, including the error_max_turns limit fallback', () => {
    assert.equal(firstGen({ class: 'budget', code: 'provider_request_budget', budget: { kind: 'provider_request_budget', limit: 128, used: 47 } }).providerRequests, 47);
    const cap = { class: 'terminal', code: 'error_max_turns' };
    assert.equal(firstGen(cap, {}, { launch_json: launchWithTurns(60) }).turns, 60, 'the launch recipe cap stands in for a legacy error_max_turns stop');
    const limit = { class: 'budget', code: 'error_max_turns', budget: { kind: 'error_max_turns', limit: 60, used: null } };
    assert.equal(firstGen(limit).turns, 60, 'a recorded limit stands in when used is null');
    const other = { class: 'budget', code: 'worker_no_verified_write_action', budget: { kind: 'worker_no_verified_write_action', limit: 10, used: 40 } };
    assert.equal(firstGen(other).providerRequests, null, 'a code that never meant a count is not count evidence without a unit');
  });

  test('a recorded requestCount / journal completion count still wins over any unit', () => {
    const unit = (u) => ({ class: 'budget', code: 'provider_request_budget', budget: { kind: 'provider_request_budget', limit: 128, used: 99, unit: u } });
    for (const u of ['ms', 'request', 'fortnight']) {
      const runtime = { requestBudget: { requestCount: 7, stop: { kind: 'provider_request_budget', unit: u, limit: 128, used: 99 } } };
      assert.equal(firstGen(unit(u), runtime).providerRequests, 7, `requestCount wins for unit ${u}`);
    }
    const completes = [1, 2, 3].map((n) => ({ v: 1, type: 'complete', requestId: `1-${n}`, generation: 1, durationMs: 5 }));
    const withCompletes = calibrate.describeTask(budgetRow(unit('ms')), { 1: completes });
    assert.equal(withCompletes.generations[0].providerRequests, 3, 'the journal completion count wins over a stop that states milliseconds');
  });

  test('a unit that is PRESENT but unreadable (7, "", "   ") fails closed as unknown -- it is never the legacy count code and never defers to the live stop unit', () => {
    const stated = (unit) => ({ class: 'budget', code: 'provider_request_budget', budget: { kind: 'provider_request_budget', limit: 128, used: 47, unit } });
    const liveRequest = { requestBudget: { stop: { kind: 'provider_request_budget', unit: 'request', limit: 128, used: 47 } } };
    for (const unit of [7, '', '   ']) {
      assert.equal(firstGen(stated(unit), liveRequest).providerRequests, null,
        `unit ${JSON.stringify(unit)} is a stated unit this tool cannot read: unknown, so not 47 legacy requests and not 47 from the live stop unit`);
    }
    assert.equal(firstGen(stated(null), liveRequest).providerRequests, 47, 'an explicit null states NO unit: the live stop record still supplies one');
    assert.equal(firstGen({ class: 'budget', code: 'provider_request_budget', budget: { kind: 'provider_request_budget', limit: 128, used: 47 } }).providerRequests, 47,
      'no unit anywhere keeps the legacy count code');
    assert.equal(firstGen(stated('Request'), liveRequest).providerRequests, 47, 'a readable count unit is unchanged, case-insensitively');
    assert.equal(firstGen(stated('turn'), liveRequest).providerRequests, 47);
    const noFailureUnit = { class: 'budget', code: 'provider_request_budget', budget: { kind: 'provider_request_budget', limit: 128, used: 47 } };
    assert.equal(firstGen(noFailureUnit, { requestBudget: { stop: { kind: 'provider_request_budget', unit: 7, limit: 128, used: 47 } } }).providerRequests, null,
      'an unreadable unit on the live stop record is equally unreadable: it does not fall back to the legacy count code either');
    const blankOnMaxTurns = { class: 'budget', code: 'error_max_turns', budget: { kind: 'error_max_turns', limit: 128, used: 60, unit: '' } };
    assert.equal(firstGen(blankOnMaxTurns, {}, { launch_json: launchWithTurns(60) }).turns, null, 'a blank unit suppresses the error_max_turns limit fallback too');
  });

  // ── A request's latency sample, for sizing an active deadline. A v4 admit/complete pair
  // (same requestId, same generation, timing.basis 'awake' on both) measures ACTIVE time; anything
  // else keeps the wall durationMs fallback and says so. ──
  const v4Timing = (activeElapsedMs, wallElapsedMs) => ({ basis: 'awake', source: 'mach_absolute_time', startedAt: 0, activeElapsedMs, wallElapsedMs, absoluteExpiresAt: 86400000 });
  const admitRec = (requestId, activeElapsedMs, over = {}) => ({ v: 4, type: 'admit', requestId, generation: 1, reservation: 100, deadlineAt: 1800000, at: activeElapsedMs, timing: v4Timing(activeElapsedMs, activeElapsedMs), ...over });
  const completeRec = (requestId, activeElapsedMs, durationMs, over = {}) => ({ v: 4, type: 'complete', requestId, generation: 1, at: activeElapsedMs, status: 200, stop: 'end_turn', outputTokens: 1, completedToolCalls: 0, visibleTextBytes: 1, streamIntegrity: 'complete', durationMs, timing: v4Timing(activeElapsedMs, durationMs), ...over });
  const latencyOf = (records) => calibrate.describeTask(row({}), { 1: records });

  test('a v4 awake admit/complete pair sizes the sample from 20 ms of ACTIVE time, not the 600020 ms wall durationMs', () => {
    const t = latencyOf([admitRec('1-1', 1000), completeRec('1-1', 1020, 600020)]);
    assert.equal(t.requestDurationCount, 1);
    assert.equal(t.requestDurationSumMs, 20);
    assert.equal(t.requestDurationP50Ms, 20);
    assert.deepEqual(t.requestDurationBasis, { awake: 1, wall: 0 });
    const g = calibrate.summarizeGroup('zai/glm-5.3', 'claude-code', [{ ...t, excluded: null }]);
    assert.equal(g.mean_request_ms, 20);
    assert.equal(g.latency_samples, 1);
    assert.deepEqual(g.latency_basis, { awake: 1, wall: 0 });
    const r = calibrate.proposeProfile({ samples: km([[10, 1], [20, 1], [30, 1], [40, 1], [50, 1]]), n_excluded: 0, mean_request_ms: 20, latency_samples: 5, latency_basis: { awake: 5, wall: 0 } });
    assert.deepEqual(r.evidence.latency_basis, { awake: 5, wall: 0 }, 'the report evidence names the basis the deadline was sized from');
  });

  test('a legacy record with no admit keeps the wall durationMs, and a mixed journal reports both bases', () => {
    const legacy = latencyOf([{ v: 1, type: 'complete', requestId: '1-1', generation: 1, durationMs: 700 }]);
    assert.equal(legacy.requestDurationSumMs, 700);
    assert.deepEqual(legacy.requestDurationBasis, { awake: 0, wall: 1 });
    const mixed = latencyOf([admitRec('1-1', 1000), completeRec('1-1', 1020, 600020), admitRec('1-2', 2000, { timing: undefined }), completeRec('1-2', 2020, 700)]);
    assert.equal(mixed.requestDurationSumMs, 720, 'one awake sample (20) + one wall sample (700)');
    assert.equal(mixed.requestDurationCount, 2);
    assert.deepEqual(mixed.requestDurationBasis, { awake: 1, wall: 1 }, 'a mixed journal never reads as if every sample were awake time');
  });

  test('a wrong requestId/generation, a non-awake basis, a regressing reading or an out-of-order pair is never claimed as awake time', () => {
    const untrusted = (records, why) => {
      const t = latencyOf(records);
      assert.equal(t.requestDurationBasis.awake, 0, why);
      assert.equal(t.requestDurationSumMs, 600020, `${why} -> the wall durationMs fallback`);
      assert.deepEqual(t.requestDurationBasis, { awake: 0, wall: 1 });
    };
    untrusted([admitRec('1-2', 1000), completeRec('1-1', 1020, 600020)], 'an admit for another requestId');
    untrusted([admitRec('1-1', 1000, { generation: 2 }), completeRec('1-1', 1020, 600020)], 'an admit from another generation');
    untrusted([admitRec('1-1', 1000, { generation: undefined, timing: v4Timing(1000, 1000) }), completeRec('1-1', 1020, 600020, { timing: { ...v4Timing(1020, 600020), basis: 'legacy_wall', source: 'legacy_journal' } })], 'a legacy_wall completion beside an awake admit');
    untrusted([admitRec('1-1', 1020), completeRec('1-1', 1000, 600020)], 'an awake reading that regressed');
    untrusted([admitRec('1-1', 1000), completeRec('1-1', 1020, 600020, { timing: v4Timing(1e300, 600020) })], 'an unrepresentable awake reading');
    untrusted([completeRec('1-1', 1020, 600020), admitRec('1-1', 1000)], 'a completion that precedes its own admit');
    untrusted([admitRec('1-1', -10), completeRec('1-1', -5, 600020)], 'a negative pair whose difference is positive (before -10, after -5 -> +5)');
  });

  test('a negative wall durationMs is not a latency sample -- no sample, no basis count, no group mean', () => {
    const negativeWall = latencyOf([{ v: 1, type: 'complete', requestId: '1-1', generation: 1, durationMs: -700 }]);
    assert.equal(negativeWall.requestDurationCount, 0, 'a negative wall duration is not a measurement');
    assert.equal(negativeWall.requestDurationSumMs, 0);
    assert.equal(negativeWall.requestDurationP50Ms, null);
    assert.deepEqual(negativeWall.requestDurationBasis, { awake: 0, wall: 0 });
    const g = calibrate.summarizeGroup('zai/glm-5.3', 'claude-code', [{ ...negativeWall, excluded: null }]);
    assert.equal(g.latency_samples, 0);
    assert.equal(g.mean_request_ms, null);
    assert.deepEqual(g.latency_basis, { awake: 0, wall: 0 });
  });

  test('refuses the primary Memda URL', () => {
    assert.equal(calibrate.refusesPrimary('http://127.0.0.1:3457'), true);
    assert.equal(calibrate.refusesPrimary('http://127.0.0.1:34571'), false);
  });
});
test('rendered brief ends with the Budget section: proxied: 128 requests and 30 minutes; proxyless: 60 turns -> by turn 48', async () => {
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const { loadWorkerBrief, renderedBriefWithBudget } = require('../lib/session-create/worker-brief');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brief-budget-'));
  try {
    const briefPath = path.join(dir, 'brief.md');
    fs.writeFileSync(briefPath, '# Task\nDo it.\n');
    const reportPath = path.join(dir, 'r.md');
    const plain = await loadWorkerBrief(briefPath, { reportPath });
    assert.ok(!plain.renderedText.includes('## Budget'));
    const withBudget = await loadWorkerBrief(briefPath, { reportPath, budget: { proxied: false, values: { maxTurns: 60 } } });
    assert.ok(withBudget.renderedText.endsWith('## Budget\nBudget: 60 turns. Write your report by turn 48; your lead can resume you.\n'));
    assert.notEqual(withBudget.renderedSha256, plain.renderedSha256);
    const re = renderedBriefWithBudget(plain, { maxProviderRequests: 128, deadlineMs: 30 * 60 * 1000, maxTurns: 60 }, { proxied: true });
    // Generation 1 states the task numbers -- lease 1 of 8, 0 used, all 128 left.
    // The time clause names
    // host-AWAKE minutes per lease x this lease, the generation's own 24 h absolute expiry
    // (measured from GENERATION MINT, never extended by a renewal), and the one bounded final
    // response CTM may ask for near the allowance.
    assert.ok(re.renderedText.endsWith('## Budget\nBudget: 128 provider requests per lease; this task may use up to 1024 (0 used so far, 128 left at lease 1 of 8). Work time is host-awake time: 30 minutes per lease, so this lease allows 30 minutes of awake work; independently, this generation expires 24 hours after it was minted, and a renewal never extends that absolute expiry. A lease renews in place while you make verifiable progress (file writes), and a resume by your lead never costs one. Near the allowance CTM may ask for one final bounded response; make no new tool calls or edits after it. Write your report before you stop making changes; your lead can resume you.\n'));
    const proxyless = renderedBriefWithBudget(plain, { maxProviderRequests: 128, deadlineMs: 30 * 60 * 1000, maxTurns: 60 }, { proxied: false });
    assert.match(proxyless.renderedText, /Budget: 60 turns\. Write your report by turn 48;/);
    assert.equal(re.originalSha256, plain.originalSha256);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── The GRANTED review
// shell. The capability probe itself is another module's; what is pinned here is that a grant is the ONLY way
// Bash reaches a reviewer, that it never reaches it without the sandbox block, and that every
// ungranted launch (including every non-ok probe reason) is byte-identical to the ungranted golden.
// The report path is a real worker id shape: the block's one writable root is the worker's own TMPDIR
// overlay, derived from it (workerTmpOverlayFor).
const REVIEW_BASE = { ...BASE_OPTS, workerProfile: 'review', claudeVersion: '9.9.9', cwd: '/tmp/proj', reportPath: '/tmp/ctmworkers1000/Iaaaaaaaa/Wbbbbbbbbbbbb/reports/11111111-2222-3333-4444-555555555555.md' };
const SHELL_SCRATCH_DIR = '/tmp/ctmworkers1000/Iaaaaaaaa/Wbbbbbbbbbbbb';
const SHELL_PATH_PREFIX = '/usr/local/libexec/ctm-claude-sandbox/bin';
const GRANTED_SHELL = { granted: true, reason: 'ok', pathPrefix: SHELL_PATH_PREFIX };
const GIT_COMMON_DIR = '/tmp/proj/.git';
// The probe's full reason vocabulary except 'ok'.
const NOT_OK_REASONS = ['flag_off', 'unsupported_platform', 'bwrap_missing', 'socat_missing', 'bwrap_userns_denied', 'nested_userns_denied', 'helper_userns_open', 'claude_binary_missing', 'sandbox_exec_missing', 'probe_timeout'];
// The weaker-mode keys no combination may ever carry.
const WEAKER_MODE_KEYS = ['enableWeakerNestedSandbox', 'allowNestedUserNamespaces', 'allowAllUnixSockets', 'allowUnixSockets', 'allowLocalBinding', 'excludedCommands'];
const SHELL_HARNESSES = [
  ['claude', (extra) => ({ ...REVIEW_BASE, ...extra })],
  ['codex', (extra) => ({ ...REVIEW_BASE, agent: 'codex', alias: 'route-x', model: 'deepseek-v4p1-flash', ...extra })],
  ['dsh', (extra) => ({ ...REVIEW_BASE, agent: 'dsh', ...extra })],
];
const SHELL_PROFILES = ['legacy', 'implementation', 'review'];
const SHELL_VALUES = [['absent', undefined], ['not granted', { granted: false, reason: 'nested_userns_denied' }], ['granted', GRANTED_SHELL]];
function settingsJsonOf(launch) {
  const at = launch.args.indexOf('--settings');
  return at < 0 ? null : launch.args[at + 1];
}
// Every profile x reviewShell x harness combination. A grant on a non-review profile is a caller bug
// and THROWS (never a silent widening), so those combinations are captured as {error} and asserted.
function shellCombinations() {
  const out = [];
  for (const profile of SHELL_PROFILES) {
    for (const [label, reviewShell] of SHELL_VALUES) {
      for (const [harness, build] of SHELL_HARNESSES) {
        const where = `${profile} / ${label} / ${harness}`;
        try {
          out.push({ where, launch: resolveWorkerLaunchParams(build({ workerProfile: profile, reviewShell, gitCommonDir: GIT_COMMON_DIR })) });
        } catch (error) {
          out.push({ where, error });
        }
      }
    }
  }
  return out;
}

test('across every profile x reviewShell x harness, Bash in a review argv implies the full sandbox block', () => {
  let bashCombinations = 0;
  for (const { where, launch, error } of shellCombinations()) {
    if (error) {
      assert.equal(error.message, 'reviewShell requires worker_profile review', `${where}: only the review-profile misuse may throw`);
      assert.equal(where.includes('granted'), true, `${where}: and it is the granted case`);
      continue;
    }
    const allowedAt = launch.args.indexOf('--allowedTools');
    if (allowedAt < 0) continue; // a dsh worker has no argv at all
    const tools = launch.args[allowedAt + 1].split(' ');
    if (!(where.startsWith('review') && tools.includes('Bash'))) continue;
    bashCombinations += 1;
    assert.equal(where, 'review / granted / claude', 'the granted Claude review worker is the ONLY combination with Bash');
    const settings = settingsJsonOf(launch);
    assert.ok(settings, `${where}: a review argv with Bash carries --settings`);
    const sandbox = JSON.parse(settings).sandbox;
    assert.equal(sandbox.enabled, true, where);
    assert.equal(sandbox.failIfUnavailable, true, where);
    assert.equal(sandbox.allowUnsandboxedCommands, false, where);
    assert.deepEqual(sandbox.network.allowedDomains, [], where);
    assert.ok(sandbox.filesystem.denyWrite.includes(REVIEW_BASE.cwd), `${where}: denyWrite carries cwd`);
    assert.ok(sandbox.filesystem.denyWrite.includes(GIT_COMMON_DIR), `${where}: denyWrite carries the git common dir`);
    assert.deepEqual(sandbox.filesystem.allowWrite, [launch.env.CTM_WORKER_TMPDIR], `${where}: the one writable root is the worker's private tmp root`);
  }
  assert.equal(bashCombinations, 1, 'exactly one combination offers Bash, so the invariant above is never vacuous');
});

test('the ONE --settings document stays valid when cleanupPeriodDays is a caller value of null or 0', () => {
  // 01-read-worker passes transcript-retention's effectiveCleanupPeriodDays(), which is null when the
  // user's settings name no window; Number(null) is 0, and Claude's schema REJECTS cleanupPeriodDays 0.
  // A rejected --settings document is discarded WHOLE, sandbox block included, so the launch then dies
  // on a host whose probe said ok.
  for (const cleanupPeriodDays of [null, 0, '0']) {
    const launch = resolveWorkerLaunchParams({ ...REVIEW_BASE, reviewShell: GRANTED_SHELL, gitCommonDir: GIT_COMMON_DIR, cleanupPeriodDays });
    const settings = JSON.parse(settingsJsonOf(launch));
    assert.equal(settings.cleanupPeriodDays, undefined, `${String(cleanupPeriodDays)}: no cleanupPeriodDays key reaches the JSON`);
    assert.equal(settings.sandbox.enabled, true, `${String(cleanupPeriodDays)}: the sandbox block still rides the same document`);
    assert.equal(settingsJsonOf(resolveWorkerLaunchParams({ ...BASE_OPTS, cleanupPeriodDays })), GUARD_SETTINGS_JSON, `${String(cleanupPeriodDays)}: and no other profile's document changes`);
  }
  // A real retention window is still threaded.
  const withDays = resolveWorkerLaunchParams({ ...REVIEW_BASE, reviewShell: GRANTED_SHELL, gitCommonDir: GIT_COMMON_DIR, cleanupPeriodDays: 30 });
  assert.equal(JSON.parse(settingsJsonOf(withDays)).cleanupPeriodDays, 30);
});

test('no profile x reviewShell x harness combination carries a weaker-mode sandbox key', () => {
  const checked = shellCombinations().filter(({ launch }) => launch && settingsJsonOf(launch) !== null);
  assert.ok(checked.length > 0, 'the sweep really parsed some --settings');
  for (const { where, launch } of checked) {
    const settings = settingsJsonOf(launch);
    for (const key of WEAKER_MODE_KEYS) {
      assert.equal(settings.includes(`"${key}"`), false, `${where}: ${key} must never appear`);
    }
  }
});

test('fail-closed: every non-ok probe reason is byte-identical to the not-granted golden -- argv AND env, PATH included', () => {
  const golden = resolveWorkerLaunchParams({ ...REVIEW_BASE });
  assert.equal('PATH' in golden.env, false, 'the ungranted golden carries no PATH key of its own');
  assert.equal('GIT_OPTIONAL_LOCKS' in golden.env, false, 'and no GIT_OPTIONAL_LOCKS');
  assert.equal(golden.args[golden.args.indexOf('--disallowedTools') + 1].split(' ').includes('Bash'), true, "the ungranted reviewer keeps today's deny list, Bash included");
  for (const reason of NOT_OK_REASONS) {
    const launch = resolveWorkerLaunchParams({ ...REVIEW_BASE, reviewShell: { granted: false, reason }, gitCommonDir: GIT_COMMON_DIR });
    assert.deepEqual(launch.args, golden.args, `${reason}: argv is unchanged`);
    assert.deepEqual(launch.env, golden.env, `${reason}: env is unchanged (PATH included)`);
  }
});

test('the host-fix PATH prefix and GIT_OPTIONAL_LOCKS land only on the grant', () => {
  const path = require('node:path');
  const granted = resolveWorkerLaunchParams({ ...REVIEW_BASE, reviewShell: GRANTED_SHELL, gitCommonDir: GIT_COMMON_DIR });
  assert.equal(granted.env.GIT_OPTIONAL_LOCKS, '0');
  assert.ok(granted.env.PATH.startsWith(`${SHELL_PATH_PREFIX}${path.delimiter}`), 'the host fix bin dir is prepended to PATH');
  assert.ok(granted.env.PATH.length > SHELL_PATH_PREFIX.length + 1, 'and the rest of PATH is still there');
  assert.equal(granted.args[granted.args.indexOf('--allowedTools') + 1].split(' ').slice(0, 2).join(' '), 'Read Bash');
  // A grant with no host fix (the probe found no PATH prefix to add) still gets the block and the git
  // env, but never a PATH key -- so nothing is prepended speculatively.
  const noPrefix = resolveWorkerLaunchParams({ ...REVIEW_BASE, reviewShell: { granted: true, reason: 'ok' }, gitCommonDir: GIT_COMMON_DIR });
  assert.equal('PATH' in noPrefix.env, false);
  assert.equal(noPrefix.env.GIT_OPTIONAL_LOCKS, '0');
  assert.ok(settingsJsonOf(noPrefix).includes('"enabled":true'), 'the sandbox block is still there');
  const notGranted = resolveWorkerLaunchParams({ ...REVIEW_BASE, reviewShell: { granted: false, reason: 'socat_missing' }, gitCommonDir: GIT_COMMON_DIR });
  assert.equal('PATH' in notGranted.env, false);
  assert.equal('GIT_OPTIONAL_LOCKS' in notGranted.env, false);
});

test('reviewShell.granted on a non-review profile is a TypeError; codex and dsh review workers are unchanged', () => {
  for (const profile of ['implementation', 'legacy']) {
    for (const shell of [GRANTED_SHELL, { granted: true, reason: 'ok' }]) {
      assert.throws(
        () => resolveWorkerLaunchParams({ ...BASE_OPTS, workerProfile: profile, reviewShell: shell, gitCommonDir: GIT_COMMON_DIR }),
        (error) => error instanceof TypeError && error.message === 'reviewShell requires worker_profile review',
        `${profile}: a granted reviewShell must refuse, never silently widen`,
      );
    }
  }
  const codexWith = resolveWorkerLaunchParams({ ...REVIEW_BASE, agent: 'codex', alias: 'route-x', model: 'deepseek-v4p1-flash', reviewShell: GRANTED_SHELL, gitCommonDir: GIT_COMMON_DIR });
  const codexWithout = resolveWorkerLaunchParams({ ...REVIEW_BASE, agent: 'codex', alias: 'route-x', model: 'deepseek-v4p1-flash' });
  assert.deepEqual(codexWith.args, codexWithout.args, 'a codex review worker has no native sandbox: its argv is unchanged');
  assert.deepEqual(codexWith.env, codexWithout.env, 'and so is its env');
  assert.equal(settingsJsonOf(codexWith), null, 'no --settings sandbox block is invented for codex');
  const dsh = resolveWorkerLaunchParams({ ...REVIEW_BASE, agent: 'dsh', reviewShell: GRANTED_SHELL, gitCommonDir: GIT_COMMON_DIR });
  assert.equal(dsh.cmd, 'dsh');
  assert.equal(dsh.args.length, 0);
});

// The sandbox block's ONE writable root is the worker's private tmp root, and
// reviewWorkerSandbox THROWS on a null one -- so with CTM_WORKER_PRIVATE_TMPDIR=0 (worker-tmp-root's
// kill switch) an ok probe used to build a launch that died on a TypeError. _reviewShellFor now
// decides for review+claude only, reads that
// switch through the SAME helper the launch builds its rule from, and degrades to NO shell with its
// own reason -- the brief sentence and `review_shell` both carry it, exactly like the non-git case.
// The probe verdict is injected (whether bwrap/socat exist here is review-shell-probe.test.js's job).
test('CTM_WORKER_PRIVATE_TMPDIR=0 withholds the shell as worker_tmpdir_disabled, never a throw', async () => {
  const path = require('node:path');
  const sandboxModule = require('../lib/session-create/worker-launch-sandbox');
  const readWorkerPart = require('../lib/session-create/delegate-worker/parts/01-read-worker');
  const cwd = path.resolve(__dirname, '..'); // a real repository dir: the granted branch asks git
  const reportPath = path.join(SHELL_SCRATCH_DIR, 'reports', '11111111-2222-3333-4444-555555555555.md');
  const verdict = { available: true, reason: 'ok', hostFix: 'installed', bwrapPath: `${SHELL_PATH_PREFIX}/bwrap`, fixit: null };
  const realProbe = sandboxModule.probeReviewShellCapability;
  const realFlag = process.env.CTM_WORKER_PRIVATE_TMPDIR;
  sandboxModule.probeReviewShellCapability = async () => verdict;
  try {
    // Control: with the kill switch OFF this exact cwd + report path DOES grant (so a green result
    // below can only come from the flag, never from a probe/git that quietly stopped working).
    const control = await readWorkerPart._reviewShellFor({ agent: 'claude', workerProfile: 'review', cwd, reportPath });
    assert.equal(control.reviewShell.granted, true, 'control: the kill switch off => the shell is granted');
    process.env.CTM_WORKER_PRIVATE_TMPDIR = '0';
    const info = await readWorkerPart._reviewShellFor({ agent: 'claude', workerProfile: 'review', cwd, reportPath });
    assert.deepEqual(info.result, { granted: false, reason: 'worker_tmpdir_disabled', host_fix: 'installed', fixit: null });
    assert.deepEqual(info.reviewShell, { granted: false, reason: 'worker_tmpdir_disabled', pathPrefix: undefined });
    assert.equal(path.isAbsolute(info.gitCommonDir), true, 'git is still asked: this cwd IS a repository');
    // The launch this decision produces is the ungranted golden: no Bash, no sandbox block (the JSON
    // is the secret-read guard alone), no PATH / GIT_OPTIONAL_LOCKS -- and no TypeError out of
    // reviewWorkerSandbox's null-tmpRoot guard.
    const launch = resolveWorkerLaunchParams({ ...REVIEW_BASE, cwd, reportPath, reviewShell: info.reviewShell, gitCommonDir: info.gitCommonDir });
    const editRule = `Edit(//${reportPath.replace(/^\/+/, '')})`;
    assert.deepEqual(
      [launch.args[launch.args.indexOf('--allowedTools') + 1], launch.args[launch.args.indexOf('--settings') + 1]],
      [`Read Grep Glob ${editRule}`, GUARD_SETTINGS_JSON],
    );
    assert.equal(launch.env.PATH, undefined, 'no host-fix PATH prefix is smuggled in');
    assert.equal(launch.env.GIT_OPTIONAL_LOCKS, undefined, 'and no git env either');
    // The reason reaches the brief sentence through the same object (profile review, so it appends).
    const { reviewShellSentence } = require('../lib/session-create/worker-brief');
    assert.match(reviewShellSentence(info.reviewShell), /^ You have no shell on this machine \(worker_tmpdir_disabled\); say what you could not verify\.$/);
  } finally {
    sandboxModule.probeReviewShellCapability = realProbe;
    if (realFlag === undefined) delete process.env.CTM_WORKER_PRIVATE_TMPDIR;
    else process.env.CTM_WORKER_PRIVATE_TMPDIR = realFlag;
  }
});

// The probe door's mount rides the SAME
// single inline `--mcp-config=<json>` token, appends whole-server `mcp__ctm-probe` to `--allowedTools`,
// and changes NOTHING else -- so the goldens above stay the no-probe shape byte-for-byte, and an
// explicit `probe: null` is the same argv as an absent one.
test('a probe mount adds exactly one mcpServers key and appends mcp__ctm-probe; nothing else moves', () => {
  const { buildProbeMount } = require('../lib/lane-probe/mount');
  const probe = buildProbeMount({
    repoRoot: '/opt/tools',
    tokenPath: '/var/lib/ctm-test/data/lane-probe/tokens/11111111-2222-3333-4444-555555555555',
    port: 3456,
    nodePath: '/usr/local/bin/node',
  });
  const bare = resolveWorkerLaunchParams({ ...BASE_OPTS });
  const launch = resolveWorkerLaunchParams({ ...BASE_OPTS, probe });
  const tokens = launch.args.filter((a) => String(a).startsWith('--mcp-config='));
  assert.equal(tokens.length, 1, 'still exactly one inline --mcp-config token');
  assert.equal(launch.args.includes('--mcp-config'), false, 'never the bare variadic flag');
  assert.deepEqual(JSON.parse(tokens[0].slice('--mcp-config='.length)), {
    mcpServers: { 'ctm-probe': { type: 'stdio', command: '/usr/local/bin/node', args: probe.args } },
  });
  assert.deepEqual(launch.allowedTools, [...bare.allowedTools, 'mcp__ctm-probe'], 'the door tool is appended, nothing else moves');
  // Everything but the two positions the door IS: the config token and the allow list.
  const shape = (launchParams) => {
    const args = argsWithoutPrompt(launchParams.args).slice();
    args[args.indexOf('--allowedTools') + 1] = '<allowed-tools>';
    args[args.findIndex((a) => String(a).startsWith('--mcp-config='))] = '<mcp-config>';
    return args;
  };
  assert.deepEqual(shape(launch), shape(bare));
  // An explicit null is byte-for-byte the same argv as an absent mount.
  assert.deepEqual(resolveWorkerLaunchParams({ ...BASE_OPTS, probe: null }).args, bare.args);
});
