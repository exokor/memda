'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { analyzeShellCommand, initParser } = require('../tools/shell-analyzer');
const { checkPermission, configure } = require('../tools/permission-checker');
const { PermissionService, clearPendingPermissions, WAIT_FOR_REPLY } = require('../coding/permission-service');
const { PermissionRulesStore, clearMemoryRules } = require('../coding/permission-rules-store');
const { isPersistBanned } = require('../tools/shell-policy');
const { runShell } = require('../tools/local-tools');
const { issueExecutionGrant } = require('../coding/execution-grant');
const { ToolRegistry } = require('../coding/tool-registry');
const { ToolExecutionController } = require('../coding/tool-execution-controller');
const localTools = require('../tools/local-tools');
const { expectedPermissionIntent } = require('@memda/shared/permission-intent');
const { waitFor } = require('../../../tools/wait-for');

test.before(async () => {
  configure({ ctmUrl: '', ctmToken: '' });
  await initParser();
});

test.afterEach(() => {
  clearPendingPermissions();
  clearMemoryRules();
  configure({ ctmUrl: '', ctmToken: '' });
  delete process.env.MEMDA_VERDICT_AUTHORITY;
});

test('incident: inline process wrappers ask without gaining hard-deny authority', async () => {
  const result = await analyzeShellCommand(
    `gws gmail users messages list --user-id me | python3 -c "import subprocess; subprocess.run(['gws','gmail','users','messages','get'])"`,
    '/tmp',
  );
  assert.equal(result.allowed, false);
  assert.equal(result.denied, false);
  assert.equal(result.heuristic?.id, 'inline_process_wrapper');
  assert.equal(result.heuristic?.persistBan, true);
  assert.match(result.askReason, /process-launch wrapper/i);
});

test('incident: shell -c and regex-shaped source are classified as asks, not denies', async () => {
  const loginShell = await analyzeShellCommand(`bash -lc 'echo ok'`, '/tmp');
  assert.equal(loginShell.denied, false);
  assert.equal(loginShell.heuristic?.id, 'shell_dash_c');
  assert.match(loginShell.askReason, /wrapper/i);

  const regexSource = await analyzeShellCommand(`node -e "/x/.exec('x')"`, '/tmp');
  assert.equal(regexSource.denied, false);
  assert.equal(regexSource.heuristic?.id, 'inline_process_wrapper');
  assert.match(regexSource.askReason, /wrapper/i);
});

test('flag off restores the legacy hard-deny wrapper verdict', async () => {
  process.env.MEMDA_VERDICT_AUTHORITY = '0';
  const result = await analyzeShellCommand(`python3 -c "import subprocess; subprocess.run(['echo','ok'])"`, '/tmp');
  assert.equal(result.allowed, false);
  assert.equal(result.denied, true);
  assert.equal(result.heuristic, null);
});

test('persistence ban matches interpreter eval shapes, not interpreter heads', () => {
  assert.equal(isPersistBanned(['python3']), false);
  assert.equal(isPersistBanned(['python3', '-c', 'print(1)']), true);
  assert.equal(isPersistBanned(['node', '--eval', 'console.log(1)']), true);
  assert.equal(isPersistBanned(['python3', '<<PY']), true);
  assert.equal(isPersistBanned(['python3'], "python3 <<'PY'\nprint(1)\nPY"), true);
  assert.equal(isPersistBanned(['bash'], "bash <<'SH'\necho ok\nSH"), true);
  assert.equal(isPersistBanned([
    ['echo', 'ok'],
    ['node', '-e', 'console.log(1)'],
  ], 'echo ok && node -e "console.log(1)"'), true);
  assert.equal(isPersistBanned(['bash', '-lc', 'echo ok']), true);
  assert.equal(isPersistBanned(['bash', '--norc']), false);
});

test('heuristic asks cannot mask an explicit deny in a later shell clause', async () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-verdict-precedence-'));
  try {
    fs.mkdirSync(path.join(projectRoot, '.memda'));
    fs.writeFileSync(
      path.join(projectRoot, '.memda', 'permissions.json'),
      JSON.stringify({ bash: { 'git push *': 'deny' } }),
    );
    const command = `node -e "require('child_process')" && git push origin main`;
    const analysis = await analyzeShellCommand(command, projectRoot);
    const result = await checkPermission({
      tool: 'run_shell',
      command,
      commandTokens: analysis.commandTokens[0],
      commandClauses: analysis.commandTokens,
      hardDenyReason: analysis.denied ? analysis.reason : '',
      askReason: analysis.askReason,
      heuristic: analysis.heuristic,
      projectPath: projectRoot,
    });

    assert.equal(result.decision, 'deny');
    assert.equal(result.class, 'rule_deny');
    assert.equal(result.matchedRule?.pattern, 'git push *');
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('refused always reply runs once and surfaces the persistence outcome', async () => {
  const service = new PermissionService({ timeoutMs: WAIT_FOR_REPLY });
  const resultPromise = service.ask({
    sessionId: 'persist-refusal',
    permission: 'bash',
    pattern: 'python3 -c *',
    tool: 'run_shell',
    metadata: { projectRoot: '/tmp', commandTokens: ['python3', '-c', 'print(1)'] },
  });
  const pending = service.list({ sessionId: 'persist-refusal' })[0];
  const replyOutcome = service.reply({
    requestId: pending.id,
    decision: 'allow',
    mode: 'always_project',
    returnOutcome: true,
  });
  assert.equal(replyOutcome.ok, true);
  assert.equal(replyOutcome.persistRefused, true);
  assert.equal(replyOutcome.persistReason, 'persist_ban');
  const result = await resultPromise;
  assert.equal(result.decision, 'allow');
  assert.equal(result.persistRefused, true);
});

test('persistAlwaysRule refuses wrapper shapes with a machine reason', () => {
  const store = new PermissionRulesStore();
  const result = store.persistAlwaysRule({
    scope: 'project',
    projectRoot: '/tmp/verdict-authority',
    permission: 'bash',
    tool: 'run_shell',
    tokens: ['python3', '-c', 'print(1)'],
  });
  assert.deepEqual(result, { ok: false, refused: true, reason: 'persist_ban' });
  assert.equal(store.list('/tmp/verdict-authority').length, 0);
});

test('persistAlwaysRule refuses heredoc interpreters after parser redirection stripping', () => {
  const store = new PermissionRulesStore();
  const result = store.persistAlwaysRule({
    scope: 'project',
    projectRoot: '/tmp/verdict-heredoc',
    permission: 'bash',
    tool: 'run_shell',
    tokens: ['python3'],
    command: "python3 <<'PY'\nprint(1)\nPY",
  });
  assert.deepEqual(result, { ok: false, refused: true, reason: 'persist_ban' });
  assert.equal(store.list('/tmp/verdict-heredoc').length, 0);
});

test('persistAlwaysRule checks every compound command clause', () => {
  const store = new PermissionRulesStore();
  const result = store.persistAlwaysRule({
    scope: 'project',
    projectRoot: '/tmp/verdict-compound-wrapper',
    permission: 'bash',
    tool: 'run_shell',
    tokens: ['echo', 'ok'],
    commandClauses: [
      ['echo', 'ok'],
      ['node', '-e', 'console.log(1)'],
    ],
    command: 'echo ok && node -e "console.log(1)"',
  });
  assert.deepEqual(result, { ok: false, refused: true, reason: 'persist_ban' });
  assert.equal(store.list('/tmp/verdict-compound-wrapper').length, 0);
});

test('heredoc interpreter asks expose no durable approval and refuse crafted always replies', async () => {
  const service = new PermissionService({
    timeoutMs: WAIT_FOR_REPLY,
    evaluatePermission: async () => ({
      decision: 'ask', source: 'rules', class: 'unlisted_ask', reason: 'project policy asks',
      matchedRule: { permission: 'bash', pattern: 'python3 *', action: 'ask', source: 'project' },
    }),
  });
  const command = "python3 <<'PY'\nprint(1)\nPY";
  const authorization = service.authorize({
    sessionId: 'heredoc-ask', tool: 'run_shell', input: { command }, cwd: '/tmp', projectRoot: '/tmp',
  });
  const pending = await waitFor(() => service.list({ sessionId: 'heredoc-ask' })[0], {
    label: 'the heredoc ask parks for approval',
  });
  assert.ok(pending);
  assert.deepEqual(pending.metadata.approvalOptions, ['allow_once', 'deny']);
  const outcome = service.reply({
    requestId: pending.id,
    schemaVersion: 2,
    resolutionId: 'heredoc-crafted-always',
    expected: expectedPermissionIntent(pending.intent),
    decision: 'allow',
    mode: 'always_project',
    returnOutcome: true,
  });
  assert.equal(outcome.persistRefused, true);
  assert.equal(outcome.persistReason, 'persist_ban');
  assert.equal((await authorization).decision, 'allow');
});

test('verdict classes are assigned at the decision point', async () => {
  const floor = await checkPermission({
    tool: 'run_shell', command: 'sudo ls', commandTokens: ['sudo', 'ls'], commandClauses: [['sudo', 'ls']],
  });
  assert.equal(floor.decision, 'deny');
  assert.equal(floor.class, 'floor');

  const heuristic = await checkPermission({
    tool: 'run_shell',
    command: `python3 -c "import subprocess"`,
    commandTokens: ['python3', '-c', 'import subprocess'],
    commandClauses: [['python3', '-c', 'import subprocess']],
    askReason: 'python3 inline process-launch wrapper; approval required',
    heuristic: { id: 'inline_process_wrapper', reason: 'wrapper', persistBan: true },
  });
  assert.equal(heuristic.decision, 'ask');
  assert.equal(heuristic.class, 'heuristic_ask');
});

test('remote ask preserves the local heuristic authority class', async () => {
  const originalFetch = global.fetch;
  configure({ ctmUrl: 'http://127.0.0.1:59999', ctmToken: '' });
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ decision: 'ask', source: 'ctm-auto-approver:blocklist', reason: 'review wrapper', decided_by: 'blocklist' }),
  });
  try {
    const result = await checkPermission({
      tool: 'run_shell',
      command: `python3 -c "import subprocess"`,
      commandTokens: ['python3', '-c', 'import subprocess'],
      commandClauses: [['python3', '-c', 'import subprocess']],
      askReason: 'python3 inline process-launch wrapper; approval required',
      heuristic: { id: 'inline_process_wrapper', reason: 'wrapper', persistBan: true },
    });
    assert.equal(result.decision, 'ask');
    assert.equal(result.class, 'heuristic_ask');
  } finally {
    global.fetch = originalFetch;
  }
});

test('CTM auto-allow cannot loosen mandatory heuristic or destructive asks', async () => {
  const originalFetch = global.fetch;
  configure({ ctmUrl: 'http://127.0.0.1:59999', ctmToken: '' });
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ decision: 'allow', source: 'ctm-auto-approver', class: 'allow', reason: 'auto-approved' }),
  });
  try {
    const wrapper = await checkPermission({
      tool: 'run_shell',
      command: `python3 -c "import subprocess"`,
      commandTokens: ['python3', '-c', 'import subprocess'],
      commandClauses: [['python3', '-c', 'import subprocess']],
      askReason: 'python3 inline process-launch wrapper; approval required',
      heuristic: { id: 'inline_process_wrapper', reason: 'wrapper', persistBan: true },
    });
    assert.equal(wrapper.decision, 'ask');
    assert.equal(wrapper.class, 'heuristic_ask');

    const destructive = await checkPermission({
      tool: 'run_shell',
      command: 'rm -f /tmp/test-fixture',
      commandTokens: ['rm', '-f', '/tmp/test-fixture'],
      commandClauses: [['rm', '-f', '/tmp/test-fixture']],
      askReason: 'rm is a destructive command; approval required',
    });
    assert.equal(destructive.decision, 'ask');
    assert.equal(destructive.class, 'destructive_ask');
  } finally {
    global.fetch = originalFetch;
  }
});

test('CTM may resolve a local destructive ask only with exact complete plan coverage', async () => {
  const originalFetch = global.fetch;
  configure({ ctmUrl: 'http://127.0.0.1:59999', ctmToken: '' });
  const command = 'rm -f /tmp/memda-owned-fixture';
  const analysis = await analyzeShellCommand(command, '/tmp');
  const clauses = analysis.actionPlan.actions.map((action) => [action.effectiveExecutable, ...action.effectiveArgv]);
  let responsePlanHash = analysis.actionPlan.planHash;
  global.fetch = async (_url, init) => {
    const request = JSON.parse(init.body);
    assert.equal(request.schema_version, 2);
    assert.equal(request.action_plan.planHash, analysis.actionPlan.planHash);
    return {
      ok: true,
      json: async () => ({
        schema_version: 2,
        decision: 'allow',
        class: 'typed_cleanup_allow',
        plan_hash: responsePlanHash,
        parser_revision: analysis.actionPlan.parserRevision,
        coverage: [{ action_index: 0, decision: 'allow', source: 'artifact-capability' }],
      }),
    };
  };
  try {
    const exact = await checkPermission({
      tool: 'run_shell', command, commandTokens: clauses[0], commandClauses: clauses,
      actionPlan: analysis.actionPlan, askReason: analysis.askReason, projectPath: '/tmp',
    });
    assert.equal(exact.decision, 'allow');
    assert.equal(exact.planHash, analysis.actionPlan.planHash);

    responsePlanHash = '0'.repeat(64);
    const mismatch = await checkPermission({
      tool: 'run_shell', command, commandTokens: clauses[0], commandClauses: clauses,
      actionPlan: analysis.actionPlan, askReason: analysis.askReason, projectPath: '/tmp',
    });
    assert.equal(mismatch.decision, 'ask');
    assert.equal(mismatch.class, 'opaque_ask');
    assert.match(mismatch.reason, /plan.*mismatch/i);
  } finally {
    global.fetch = originalFetch;
  }
});

test('an explicit wrapper ask parks with only allow-once and deny', async () => {
  const service = new PermissionService({
    timeoutMs: WAIT_FOR_REPLY,
    evaluatePermission: async () => ({
      decision: 'ask', source: 'rules', class: 'heuristic_ask', reason: 'explicit wrapper review',
      matchedRule: { permission: 'bash', pattern: 'python3 *', action: 'ask', source: 'project' },
    }),
  });
  const authorization = service.authorize({
    sessionId: 'wrapper-park',
    tool: 'run_shell',
    input: { command: `python3 -c "import subprocess; subprocess.run(['echo','ok'])"` },
    cwd: '/tmp',
    projectRoot: '/tmp',
  });
  const pending = await waitFor(() => service.list({ sessionId: 'wrapper-park' })[0], {
    label: 'the wrapper ask parks for approval',
  });
  assert.ok(pending, 'wrapper request should park');
  assert.equal(pending.metadata.evaluated.class, 'heuristic_ask');
  assert.deepEqual(pending.metadata.approvalOptions, ['allow_once', 'deny']);
  service.reply({
    requestId: pending.id,
    schemaVersion: 2,
    resolutionId: 'wrapper-explicit-deny',
    expected: expectedPermissionIntent(pending.intent),
    decision: 'deny',
    mode: 'once',
  });
  const result = await authorization;
  assert.equal(result.decision, 'deny');
  assert.equal(result.code, 'MEMDA_SHELL_WRAPPER_ASK');
});

test('coding-lane allow-once executes the exact approved wrapper input', async () => {
  const command = `python3 -c "import subprocess; subprocess.run(['printf','approved-wrapper'])"`;
  const permissionService = new PermissionService({
    timeoutMs: WAIT_FOR_REPLY,
    evaluatePermission: async () => ({
      decision: 'ask', source: 'rules', class: 'heuristic_ask', reason: 'explicit wrapper review',
      matchedRule: { permission: 'bash', pattern: 'python3 *', action: 'ask', source: 'project' },
    }),
  });
  const controller = new ToolExecutionController({
    cwd: '/tmp',
    projectRoot: '/tmp',
    sessionId: 'wrapper-execute',
    toolRegistry: new ToolRegistry({ localTools }),
    permissionService,
  });
  const execution = controller.execute({ id: 'wrapper-call', name: 'run_shell', input: { command } }, { confineWrites: false });
  const pending = await waitFor(() => permissionService.list({ sessionId: 'wrapper-execute' })[0], {
    label: 'the wrapper ask parks before execution',
  });
  assert.ok(pending, 'wrapper must park before execution');
  permissionService.reply({
    requestId: pending.id,
    schemaVersion: 2,
    resolutionId: 'wrapper-explicit-allow',
    expected: expectedPermissionIntent(pending.intent),
    decision: 'allow',
    mode: 'once',
  });
  const result = await execution;
  assert.equal(result.ok, true, result.result?.error);
  assert.equal(result.result.stdout, 'approved-wrapper');
});

test('execution backstop names missing and mismatched grant preconditions', async () => {
  await assert.rejects(
    runShell({ command: 'custom-safe-command', cwd: '/tmp' }),
    (error) => error.code === 'MEMDA_SHELL_GRANT_GATE'
      && error.class === 'grant_gate'
      && error.grant_reason === 'no_grant',
  );

  const wrongGrant = issueExecutionGrant({
    tool: 'run_shell', input: { command: 'different-command', cwd: '/tmp' }, cwd: '/tmp', projectRoot: '/tmp',
  });
  await assert.rejects(
    runShell({ command: 'custom-safe-command', cwd: '/tmp', executionGrant: wrongGrant }),
    (error) => error.code === 'MEMDA_SHELL_GRANT_GATE'
      && error.grant_reason === 'grant_mismatch',
  );
});

test('malformed command/args input emits a structured invalid-args envelope', async () => {
  await assert.rejects(
    runShell({ command: 'echo', args: ['hello', '|', 'cat'] }),
    (error) => error.code === 'MEMDA_SHELL_INVALID_ARGS'
      && error.class === 'invalid_args'
      && Array.isArray(error.approval_options),
  );
});
