'use strict';

// Regression tests for compound-shell-command permission evaluation.
//
// Bug: the Memda coding permission path classified a compound `run_shell`
// command by ONLY its first clause (coding/permission-service.js used
// analysis.commandTokens[0]). With a coding session whose cwd was ~/repo-b but
// a task targeting ~/repo, the agent prefixed every command with
// `cd ~/repo/...`. `cd` has no allow rule, so the whole compound reduced to
// `cd *` -> ask, and the interactive run parked forever (silent hang).
//
// The same first-clause reduction is a security hole: `ls && rm -rf /` reduced
// to `ls *` -> allow, so the destructive clause was never evaluated.
//
// Fix: evaluate EVERY clause and take the most-restrictive decision
// (deny > ask > allow); pure navigation builtins (cd/pushd/popd) are allow,
// which is only sound because every sibling clause is still evaluated.

const test = require('node:test');
const assert = require('node:assert/strict');

const { checkPermission, evaluateBashClauses, configure } = require('../tools/permission-checker');
const { DEFAULT_RULES } = require('../tools/permission-rules');
const {
  PermissionService,
  WAIT_FOR_REPLY,
  clearPendingPermissions,
} = require('../coding/permission-service');

// flush() awaits a REAL (unmocked) setImmediate so any
// microtask hops the code under test takes BEFORE it registers its own (mocked)
// setTimeout call get a chance to run first -- checkPermission() does a couple of
// awaits (evaluateLocalPermission, etc.) before it reaches the fetch call whose
// mock schedules the timer these tests need to `tick()` past. Two flushes proved
// sufficient empirically for every call site below; kept as one shared constant
// rather than re-deriving it per call site.
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}
async function flushTwice() {
  await flush();
  await flush();
}

test('evaluateBashClauses: `cd <dir> && wc && cat` is allow (no longer parks on cd)', () => {
  const clauses = [
    ['cd', '/Users/example/repo/site-improved-v2'],
    ['wc', '-l', 'index.html', 'css/style.css', 'js/main.js'],
    ['cat', 'index.html'],
  ];
  const r = evaluateBashClauses(clauses, DEFAULT_RULES);
  assert.equal(r.action, 'allow');
});

test('evaluateBashClauses: a destructive trailing clause is NOT masked by an allow-listed first clause', () => {
  // `ls -la && rm -rf /` — first clause allow, second clause destructive.
  // Destructive heads (rm) escalate to 'ask', not a hard 'deny' — only
  // the immutable floor (sudo/su/dd/...) is a hard deny.
  const clauses = [['ls', '-la'], ['rm', '-rf', '/']];
  const r = evaluateBashClauses(clauses, DEFAULT_RULES);
  assert.equal(r.action, 'ask');
  assert.equal(r.source, 'destructive');
});

test('evaluateBashClauses: a floor trailing clause is NOT masked by an allow-listed first clause', () => {
  // `ls -la && sudo rm -rf /` — floor (sudo) still hard-denies across clauses.
  const clauses = [['ls', '-la'], ['sudo', 'rm', '-rf', '/']];
  const r = evaluateBashClauses(clauses, DEFAULT_RULES);
  assert.equal(r.action, 'deny');
  assert.equal(r.source, 'denylist');
});

test('evaluateBashClauses: most-restrictive — `cd && git push` asks (not silently allowed, not stuck on cd)', () => {
  const clauses = [['cd', '/repo'], ['git', 'push', '--force']];
  const r = evaluateBashClauses(clauses, DEFAULT_RULES);
  assert.equal(r.action, 'ask');
  assert.match(r.reason, /git push/);
});

test('evaluateBashClauses: a bare navigation clause is allow', () => {
  assert.equal(evaluateBashClauses([['cd', '/tmp']], DEFAULT_RULES).action, 'allow');
  assert.equal(evaluateBashClauses([['pushd', '/tmp']], DEFAULT_RULES).action, 'allow');
  assert.equal(evaluateBashClauses([['popd']], DEFAULT_RULES).action, 'allow');
});

test('evaluateBashClauses: an unmatched command still asks', () => {
  const r = evaluateBashClauses([['cd', '/x'], ['unknown-helper', '--flag']], DEFAULT_RULES);
  assert.equal(r.action, 'ask');
});

test('checkPermission: run_shell with commandClauses for the exact failing command -> allow', async () => {
  const res = await checkPermission({
    tool: 'run_shell',
    command: 'cd ~/repo/site-improved-v2 && wc -l index.html css/style.css js/main.js && cat index.html',
    commandTokens: ['cd', '~/repo/site-improved-v2'],
    commandClauses: [
      ['cd', '~/repo/site-improved-v2'],
      ['wc', '-l', 'index.html', 'css/style.css', 'js/main.js'],
      ['cat', 'index.html'],
    ],
    // projectPath '' avoids the per-directory trust lookup (which touches brain);
    // the rule layer is what we're exercising here.
    projectPath: '',
    mode: 'build',
  });
  assert.equal(res.decision, 'allow');
});

test('evaluateBashClauses: the exact 24-min-hang command `cd && find | sort && du -sh` is allow', () => {
  // A regression: a read-only inspection parked for many minutes because `du` had
  // no allow rule, so the per-clause most-restrictive evaluator returned `ask`.
  const clauses = [
    ['cd', '/Users/example/repo'],
    ['echo', '=== v3 tree ==='],
    ['find', 'site-improved-v3', '-type', 'f'],
    ['sort'],
    ['echo', '=== v3 sizes ==='],
    ['du', '-sh', 'site-improved-v3'],
  ];
  const r = evaluateBashClauses(clauses, DEFAULT_RULES);
  assert.equal(r.action, 'allow');
});

test('checkPermission: the exact `cd … && find … | du -sh` command auto-allows offline (no CTM)', async () => {
  // With NO CTM configured (the bridge skipped), the read-only allowlist alone
  // must allow it — so the hang cannot recur even when CTM is unreachable.
  const res = await checkPermission({
    tool: 'run_shell',
    command: 'cd /Users/example/repo && echo "=== v3 tree ==="; find site-improved-v3 -type f | sort; echo "=== v3 sizes ==="; du -sh site-improved-v3',
    commandClauses: [
      ['cd', '/Users/example/repo'],
      ['echo', '=== v3 tree ==='],
      ['find', 'site-improved-v3', '-type', 'f'],
      ['sort'],
      ['echo', '=== v3 sizes ==='],
      ['du', '-sh', 'site-improved-v3'],
    ],
    projectPath: '',
    mode: 'build',
  });
  assert.equal(res.decision, 'allow');
});

test('evaluateBashClauses: more read-only inspectors auto-allow (du/stat/file/tree/realpath/which)', () => {
  for (const tokens of [['du', '-sh', 'x'], ['stat', 'x'], ['file', 'x'], ['tree', 'x'], ['realpath', 'x'], ['which', 'node']]) {
    assert.equal(evaluateBashClauses([tokens], DEFAULT_RULES).action, 'allow', `${tokens[0]} should auto-allow`);
  }
});

test('evaluateBashClauses: `git -C <repo> status` auto-allows (global option no longer parks the agent)', () => {
  // The coding agent emits `git -C <repo> <sub>` because its cwd differs from the
  // repo. Before the fix the arity prefix was `git -C` -> pattern `git -C *` ->
  // no rule -> ask, so every read-only status/diff parked behind an approval.
  const r = evaluateBashClauses([['git', '-C', '/Users/example/repo-b', 'status', '--short']], DEFAULT_RULES);
  assert.equal(r.action, 'allow');
  assert.match(r.reason, /git status/);
});

test('evaluateBashClauses: `git -c alias…` config injection is NOT auto-allowed (stays ask)', () => {
  const r = evaluateBashClauses([['git', '-c', 'core.pager=cat', 'status']], DEFAULT_RULES);
  assert.equal(r.action, 'ask');
});

test('checkPermission: the exact screenshot command `git -C <repo> status --short | head` -> allow', async () => {
  const res = await checkPermission({
    tool: 'run_shell',
    command: 'git -C /Users/example/repo-b status --short 2>&1 | head -40',
    commandTokens: ['git', '-C', '/Users/example/repo-b', 'status', '--short'],
    commandClauses: [
      ['git', '-C', '/Users/example/repo-b', 'status', '--short'],
      ['head', '-40'],
    ],
    projectPath: '',
    mode: 'build',
  });
  assert.equal(res.decision, 'allow');
});

test('checkPermission: run_shell compound bypass is closed (`ls && rm -rf /` -> ask, not silently allowed)', async () => {
  // Destructive heads (rm) are no longer a hard deny — they escalate to
  // an ask requiring explicit approval, but the trailing destructive clause
  // still can never be masked by the benign leading `ls` clause.
  const res = await checkPermission({
    tool: 'run_shell',
    command: 'ls -la && rm -rf /',
    commandTokens: ['ls', '-la'],
    commandClauses: [['ls', '-la'], ['rm', '-rf', '/']],
    projectPath: '',
    mode: 'build',
  });
  assert.equal(res.decision, 'ask');
  assert.equal(res.source, 'destructive');
});

test('checkPermission: run_shell compound bypass with a floor head is still a hard deny (`ls && sudo rm -rf /` -> deny)', async () => {
  const res = await checkPermission({
    tool: 'run_shell',
    command: 'ls -la && sudo rm -rf /',
    commandTokens: ['ls', '-la'],
    commandClauses: [['ls', '-la'], ['sudo', 'rm', '-rf', '/']],
    projectPath: '',
    mode: 'build',
  });
  assert.equal(res.decision, 'deny');
  assert.equal(res.source, 'denylist');
});

// The unification: every governed action reaches CTM's shared kernel. Memda's
// path-aware protections remain provider constraints and can tighten CTM's
// answer, but no tool family owns a separate decision system.
test('checkPermission routes shell, file, MCP, skill, and external actions to the CTM kernel', async () => {
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: JSON.parse(opts.body) });
    return {
      ok: true,
      json: async () => ({
        decision: 'allow', source: 'ctm-auto-approver:auto', reason: 'unified decider',
        actionHash: 'a'.repeat(64), trace: [{ gate: 'deterministic-policy', outcome: 'allow' }],
        degraded: false,
      }),
    };
  };
  configure({ ctmUrl: 'http://localhost:59999', ctmToken: '' });
  try {
    const actions = [
      { tool: 'run_shell', command: 'mkdir -p build', commandClauses: [['mkdir', '-p', 'build']] },
      { tool: 'read_file', command: '/repo/README.md' },
      { tool: 'edit_file', command: '/repo/src/app.js' },
      { tool: 'mcp_call', command: 'github.create_issue', args: { title: 'Test' } },
      { tool: 'skill', command: 'browser-test' },
      { tool: 'mail_send', args: { subject: 'Status' } },
    ];
    for (const action of actions) {
      const result = await checkPermission({ ...action, projectPath: '/repo', mode: 'build', sessionId: 's-1' });
      assert.equal(result.decision, 'allow');
      assert.equal(result.degraded, false);
      assert.match(result.actionHash, /^[a-f0-9]{64}$/);
    }
    assert.equal(calls.length, actions.length);
    assert.ok(calls.every((call) => call.url.includes('/api/permissions/check')));
    assert.ok(calls.every((call) => call.body.envelope?.actionHash), 'every request carries an ActionEnvelope');
  } finally {
    global.fetch = origFetch;
    configure({ ctmUrl: '', ctmToken: '' });
  }
});

test('CTM outage is visible and preserves local path protection', async () => {
  const origFetch = global.fetch;
  global.fetch = async () => { throw new Error('ECONNREFUSED'); };
  configure({ ctmUrl: 'http://localhost:59999', ctmToken: '' });
  try {
    const result = await checkPermission({
      tool: 'edit_file', command: '/repo/.env', projectPath: '/repo', mode: 'build', sessionId: 's-1',
    });
    assert.equal(result.decision, 'ask');
    assert.equal(result.degraded, true);
    assert.match(result.actionHash, /^[a-f0-9]{64}$/);
    assert.match(result.reason, /bridge unavailable.*manual approval/i);
  } finally {
    global.fetch = origFetch;
    configure({ ctmUrl: '', ctmToken: '' });
  }
});

// Regression ("why isn't cp auto-approved"): the coding agent never configured
// the CTM bridge (only chat.js did), so run_shell fell to the stricter LOCAL
// rules where `cp` defaults to per-clause `ask` — parking commands the user's
// Permission tab allows (Bash(cp:*)/Bash(cd:*)). With the bridge configured (the
// boot fix in agent.js), run_shell routes to CTM's approver = the Permission tab.
test('run_shell cp compound: base policy allows locally and the CTM bridge remains authoritative when configured', async () => {
  const command = 'cd /Users/example/repo && cp -R /Users/example/repo-b/site site-v2-fixed && echo OK && ls site-v2-fixed';
  const commandClauses = [
    ['cd', '/Users/example/repo'],
    ['cp', '-R', '/Users/example/repo-b/site', 'site-v2-fixed'],
    ['echo', 'OK'],
    ['ls', 'site-v2-fixed'],
  ];

  // UNCONFIGURED — the coding agent's broken state: local rules, cp clause -> ask.
  configure({ ctmUrl: '', ctmToken: '' });
  const local = await checkPermission({ tool: 'run_shell', command, commandClauses, projectPath: '/Users/example/repo', mode: 'build' });
  assert.equal(local.decision, 'allow');
  assert.equal(local.source, 'rules');
  assert.match(local.reason, /Base policy/, 'the shared base policy resolves every clause');

  // CONFIGURED — the boot fix: run_shell routes to CTM's approver (Permission tab) -> allow.
  const origFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ decision: 'allow', source: 'ctm-auto-approver:user-allow', reason: 'Permission Manager allow rule matched: Bash(cd:*)' }) });
  configure({ ctmUrl: 'http://localhost:59999', ctmToken: '' });
  try {
    const bridged = await checkPermission({ tool: 'run_shell', command, commandClauses, projectPath: '/Users/example/repo', mode: 'build' });
    assert.equal(bridged.decision, 'allow');
    assert.equal(bridged.source, 'ctm-auto-approver:user-allow', 'decided by the Permission tab via the bridge, not local rules');
  } finally {
    global.fetch = origFetch;
    configure({ ctmUrl: '', ctmToken: '' });
  }
});

// End-to-end regression for the actual hang: a coding session whose cwd is
// ~/repo-b but whose task targets ~/repo runs `cd ~/repo/... && ...`.
// In interactive (WAIT_FOR_REPLY) mode this used to park forever on `cd *`.
// It must now resolve to allow with NOTHING left pending — through the real
// buildToolPermissionRequests -> analyzeShellCommand -> checkPermission path.
test('PermissionService.authorize: the exact failing command auto-allows in interactive mode (no park)', async () => {
  clearPendingPermissions();
  const service = new PermissionService({ timeoutMs: WAIT_FOR_REPLY });
  const result = await service.authorize({
    sessionId: 's-repo-b',
    tool: 'run_shell',
    input: {
      command: 'cd ~/repo/site-improved-v2 && wc -l index.html css/style.css js/main.js && cat index.html',
    },
    cwd: '/Users/example/repo-b',
    projectRoot: '/Users/example/repo-b',
    mode: 'build',
  });
  assert.equal(result.decision, 'allow');
  assert.equal(service.list({ sessionId: 's-repo-b' }).length, 0, 'nothing should be left parked');
});

// Part C: the coding goal is forwarded to CTM's goal-aligned verifier. Before,
// the bridge body never carried it, so the verifier always ran in its weaker
// no-goal mode.
test('checkPermission forwards the coding goal in the CTM bridge body', async () => {
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (!String(url).includes('/api/permissions/memda-record')) {
      calls.push(JSON.parse(opts.body));
    }
    return { ok: true, json: async () => ({ decision: 'allow', source: 'ctm-auto-approver:auto', reason: 'ok' }) };
  };
  configure({ ctmUrl: 'http://localhost:59999', ctmToken: '' });
  try {
    await checkPermission({
      tool: 'run_shell', command: 'mkdir -p .preview',
      commandClauses: [['mkdir', '-p', '.preview']], projectPath: '/repo', mode: 'build',
      goal: 'Batch-resize the gallery images',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].goal, 'Batch-resize the gallery images', 'bridge body carries the goal');
  } finally {
    global.fetch = origFetch;
    configure({ ctmUrl: '', ctmToken: '' });
  }
});

test('permission request v2 rollback sends a legacy envelope without weakening local asks', async () => {
  const calls = [];
  const origFetch = global.fetch;
  const previousFlag = process.env.CTM_PERMISSION_REQUEST_V2;
  global.fetch = async (_url, opts) => {
    calls.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ decision: 'allow', source: 'legacy-ctm' }) };
  };
  process.env.CTM_PERMISSION_REQUEST_V2 = '0';
  configure({ ctmUrl: 'http://localhost:59999', ctmToken: '' });
  try {
    const result = await checkPermission({
      tool: 'run_shell', command: 'rm -f fixture', projectPath: '/repo', mode: 'build',
      actionPlan: {
        version: 2, parserRevision: 'test', planHash: 'plan-test', rawCommand: 'rm -f fixture',
        cwd: '/repo', projectRoot: '/repo', actions: [{ index: 0, effectiveExecutable: 'rm', effectiveArgv: ['-f', 'fixture'] }],
      },
    });
    assert.equal(calls[0].schema_version, 1);
    assert.equal(calls[0].action_plan, null);
    assert.deepEqual(calls[0].artifact_capabilities, []);
    assert.equal(result.decision, 'ask', 'a legacy allow cannot bypass the local destructive ask');
  } finally {
    global.fetch = origFetch;
    if (previousFlag === undefined) delete process.env.CTM_PERMISSION_REQUEST_V2;
    else process.env.CTM_PERMISSION_REQUEST_V2 = previousFlag;
    configure({ ctmUrl: '', ctmToken: '' });
  }
});

// Part C end-to-end: goal threads PermissionService.authorize -> buildToolPermission
// Requests -> check.goal -> checkPermission -> bridge body, through the real path.
test('PermissionService.authorize threads goal into the CTM bridge body', async () => {
  clearPendingPermissions();
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (!String(url).includes('/api/permissions/memda-record')) {
      const body = JSON.parse(opts.body);
      calls.push(body);
      return {
        ok: true,
        json: async () => ({
          schema_version: 2,
          decision: 'allow',
          source: 'ctm-auto-approver:auto',
          reason: 'ok',
          plan_hash: body.action_plan.planHash,
          parser_revision: body.action_plan.parserRevision,
          coverage: body.action_plan.actions.map((action) => ({ action_index: action.index, decision: 'allow' })),
        }),
      };
    }
    return { ok: true, json: async () => ({ decision: 'allow', source: 'ctm-auto-approver:auto', reason: 'ok' }) };
  };
  configure({ ctmUrl: 'http://localhost:59999', ctmToken: '' });
  try {
    const service = new PermissionService({ timeoutMs: WAIT_FOR_REPLY });
    const res = await service.authorize({
      sessionId: 's-goal',
      tool: 'run_shell',
      input: { command: 'mkdir -p .preview && for f in a.jpg; do sips -Z 400 "$f"; done' },
      cwd: '/repo',
      projectRoot: '/repo',
      mode: 'build',
      goal: 'Make 400px preview thumbnails for the photo gallery',
    });
    assert.equal(res.decision, 'allow');
    assert.equal(calls.length, 1, 'the bridge was consulted');
    assert.equal(calls[0].goal, 'Make 400px preview thumbnails for the photo gallery');
  } finally {
    global.fetch = origFetch;
    configure({ ctmUrl: '', ctmToken: '' });
  }
});

// Part A: the bridge must wait long enough for CTM's verifier (its own budget is
// 20s) instead of the old hard 2s, which cut the verifier off and parked every
// medium-risk command on the static fallback. A bridge that resolves at ~2.3s is
// now AWAITED (and its allow is honoured), not aborted.
test('checkPermission waits past 2s for a slow verifier (no premature abort)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    // Resolve after 2.3s — beyond the old 2000ms cutoff, well within the new budget.
    await new Promise((r) => setTimeout(r, 2300));
    return { ok: true, json: async () => ({ decision: 'allow', source: 'ctm-auto-approver:verifier', reason: 'goal-aligned' }) };
  };
  configure({ ctmUrl: 'http://localhost:59999', ctmToken: '' });
  try {
    const resPromise = checkPermission({
      tool: 'run_shell', command: 'for f in a b; do sips -Z 400 "$f"; done',
      commandClauses: [['for'], ['sips', '-Z', '400']], projectPath: '/repo', mode: 'build',
    });
    await flushTwice(); // let checkPermission's own awaits reach the fetch mock's setTimeout(2300) call
    t.mock.timers.tick(2300);
    const res = await resPromise;
    assert.equal(res.decision, 'allow', 'the verifier verdict landed instead of being aborted at 2s');
    assert.equal(res.source, 'ctm-auto-approver:verifier');
  } finally {
    global.fetch = origFetch;
    configure({ ctmUrl: '', ctmToken: '' });
  }
});

test('checkPermission reports a slow CTM bridge while the verifier continues', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const origFetch = global.fetch;
  const slowSignals = [];
  global.fetch = async () => {
    await new Promise((resolve) => setTimeout(resolve, 650));
    return { ok: true, json: async () => ({ decision: 'ask', source: 'ctm-verifier', reason: 'human review' }) };
  };
  configure({ ctmUrl: 'http://localhost:59999', ctmToken: '' });
  try {
    const resultPromise = checkPermission({
      tool: 'run_shell', command: 'custom-review-command', commandClauses: [['custom-review-command']],
      projectPath: '/repo', mode: 'build', onBridgeSlow: (signal) => slowSignals.push(signal),
    });
    await flushTwice(); // let checkPermission's own awaits reach the fetch mock's setTimeout(650) call
    t.mock.timers.tick(650);
    const result = await resultPromise;
    assert.equal(result.decision, 'ask');
    assert.equal(slowSignals.length, 1);
    assert.equal(slowSignals[0].degraded, true);
    assert.match(slowSignals[0].reason, /taking longer/i);
  } finally {
    global.fetch = origFetch;
    configure({ ctmUrl: '', ctmToken: '' });
  }
});

// A configured authority that is unreachable cannot silently disappear from the
// decision chain. Even a locally safe command parks with a visible degraded reason.
test('checkPermission fails closed to a degraded ask when CTM errors', async () => {
  const origFetch = global.fetch;
  global.fetch = async () => { throw new Error('ECONNREFUSED'); };
  configure({ ctmUrl: 'http://localhost:59999', ctmToken: '' });
  try {
    const res = await checkPermission({
      tool: 'run_shell', command: 'mkdir -p .preview',
      commandClauses: [['mkdir', '-p', '.preview']], projectPath: '/repo', mode: 'build',
    });
    assert.equal(res.decision, 'ask');
    assert.equal(res.class, 'degraded_ask');
    assert.equal(res.degraded, true);
    assert.match(res.reason, /manual approval required/i);
  } finally {
    global.fetch = origFetch;
    configure({ ctmUrl: '', ctmToken: '' });
  }
});

test('checkPermission: a write_outside_root always escalates (ask), even when the project dir is trusted', async () => {
  // The out-of-project-root write boundary must NOT be auto-allowed by per-directory
  // trust (write_outside_root is in ALWAYS_ASK_TOOLS) — it escalates for approval so the
  // user can allow once / always. This is the Codex deny→ask→allow boundary.
  const res = await checkPermission({
    tool: 'write_outside_root',
    command: '/tmp/somewhere-outside/notes.txt',
    projectPath: process.cwd(),
    sessionId: 's-esc',
  });
  assert.equal(res.decision, 'ask');
});

// agent.js and chat.js configure the
// permission bridge with the ONE shared resolver (ctm-context-client.resolveApiBaseUrl), so the no-CTM
// switch turns it off (local rules apply) instead of defaulting to the primary on 3456.
test('permission bridge URL: the shared resolver honors the no-CTM switch, and a null URL means bridge off', () => {
  const { resolveApiBaseUrl } = require('../memory/ctm-context-client');
  const { isCtmPermissionBridgeConfigured: isConfigured } = require('../tools/permission-checker');
  assert.equal(resolveApiBaseUrl({ MEMDA_CTM_API: '0' }) || null, null);
  assert.equal(resolveApiBaseUrl({ CTM_API_BASE_URL: 'http://127.0.0.1:4999' }), 'http://127.0.0.1:4999');
  assert.equal(resolveApiBaseUrl({ CTM_PORT: '4888' }), 'http://127.0.0.1:4888');
  for (const file of ['../agent.js', '../chat.js']) {
    const src = require('fs').readFileSync(require('path').join(__dirname, file), 'utf8');
    assert.match(src, /configurePermissions\(\{ ctmUrl: (ctmContextClient\.)?resolveApiBaseUrl\(process\.env\) \|\| null,/, `${file} configures the bridge through the shared resolver`);
  }
  configure({ ctmUrl: null });
  try {
    assert.equal(isConfigured(), false);
  } finally {
    configure({ ctmUrl: '', ctmToken: '' });
  }
});
