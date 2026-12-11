'use strict';

// The "no dead-end" half of the shell sandbox: in a headless coding turn an unlisted
// run_shell command normally evaluates to 'ask' → auto-deny. With MEMDA_SHELL_SANDBOX on
// (and a backend available) the permission layer instead returns allow+sandbox so the
// command reaches the runner, which executes it CONTAINED.

const test = require('node:test');
const assert = require('node:assert/strict');
const { PermissionService } = require('../coding/permission-service');
const shellSandbox = require('../coding/shell-sandbox');

function svc() {
  // Inject the evaluator so an unlisted command deterministically lands on 'ask'
  // (which the headless path turns into deny — or, with the sandbox, allow).
  return new PermissionService({
    timeoutMs: 5000,
    headlessPolicy: 'reject',
    evaluatePermission: async () => ({ decision: 'ask', reason: 'unlisted' }),
  });
}

function withFlag(value, fn) {
  const prev = process.env.MEMDA_SHELL_SANDBOX;
  if (value === null) delete process.env.MEMDA_SHELL_SANDBOX;
  else process.env.MEMDA_SHELL_SANDBOX = value;
  return Promise.resolve().then(fn).finally(() => {
    if (prev === undefined) delete process.env.MEMDA_SHELL_SANDBOX;
    else process.env.MEMDA_SHELL_SANDBOX = prev;
  });
}

test('headless unlisted run_shell is containment-first even when the global sandbox flag is off', async () => {
  const res = await withFlag(null, () => svc().authorize({
    sessionId: 's', tool: 'run_shell', input: { command: 'sips --help' }, cwd: '/repo', headless: true,
  }));
  if (shellSandbox.sandboxAvailable()) {
    assert.equal(res.decision, 'allow');
    assert.equal(res.source, 'sandbox');
  } else {
    assert.equal(res.decision, 'deny');
    assert.equal(res.code, 'MEMDA_SHELL_UNLISTED_DENIED');
  }
});

test('headless unlisted run_shell is ALLOWED + routed to the sandbox when the flag is on', async () => {
  await withFlag('1', async () => {
    const res = await svc().authorize({
      sessionId: 's', tool: 'run_shell', input: { command: 'sips --help' }, cwd: '/repo', headless: true,
    });
    if (shellSandbox.sandboxAvailable()) {
      assert.equal(res.decision, 'allow', 'unlisted command is no longer a dead-end');
      assert.equal(res.source, 'sandbox');
    } else {
      // No OS sandbox backend → graceful fallback to the deny (no false safety).
      assert.equal(res.decision, 'deny');
    }
  });
});

test('headless unlisted run_shell returns a structured deny when containment is unavailable', async () => {
  const original = shellSandbox.sandboxAvailable;
  shellSandbox.sandboxAvailable = () => false;
  try {
    const res = await svc().authorize({
      sessionId: 's', tool: 'run_shell', input: { command: 'definitely-unlisted --help' }, cwd: '/repo', headless: true,
    });
    assert.equal(res.decision, 'deny');
    assert.equal(res.code, 'MEMDA_SHELL_UNLISTED_DENIED');
    assert.equal(res.command_head, 'definitely-unlisted');
    assert.equal(res.needs_attention, true);
    assert.deepEqual(res.approval_options.map((item) => item.action), [
      'allow_once', 'allow_always_project', 'allow_always_user',
    ]);
  } finally {
    shellSandbox.sandboxAvailable = original;
  }
});

test('interactive inline Python runs in containment without asking, matching Codex on-request semantics', async () => {
  const original = shellSandbox.sandboxAvailable;
  shellSandbox.sandboxAvailable = () => true;
  let asked = 0;
  try {
    const service = new PermissionService({
      timeoutMs: 5000,
      evaluatePermission: async () => ({
        decision: 'ask', source: 'heuristic', class: 'heuristic_ask',
        reason: 'inline_generated_source', matchedRule: null,
      }),
    });
    service.ask = async () => {
      asked += 1;
      throw new Error('interactive sandbox-first command must not park for approval');
    };
    const result = await service.authorize({
      sessionId: 'interactive-inline-python',
      tool: 'run_shell',
      input: { command: `cd /tmp && python3 -c "import json; print(json.load(open('fixture.json')))"` },
      cwd: '/repo',
      projectRoot: '/repo',
      headless: false,
    });
    assert.equal(result.decision, 'allow');
    assert.equal(result.source, 'sandbox');
    assert.equal(result.requireContainment, true);
    assert.equal(asked, 0);
  } finally {
    shellSandbox.sandboxAvailable = original;
  }
});

test('interactive sandbox-first never overrides an explicit ask rule or degraded verifier', async () => {
  const original = shellSandbox.sandboxAvailable;
  shellSandbox.sandboxAvailable = () => true;
  try {
    for (const evaluated of [
      {
        decision: 'ask', source: 'rules', class: 'unlisted_ask', reason: 'explicit project policy',
        matchedRule: { permission: 'bash', pattern: 'python3 *', action: 'ask', source: 'project' },
      },
      {
        decision: 'ask', source: 'bridge', class: 'unlisted_ask', reason: 'policy bridge unavailable',
        matchedRule: null, degraded: true,
      },
    ]) {
      let asked = 0;
      const service = new PermissionService({
        timeoutMs: 5000,
        evaluatePermission: async () => evaluated,
      });
      service.ask = async () => {
        asked += 1;
        return { decision: 'deny', source: 'user', reason: 'test completed the prompt' };
      };
      const result = await service.authorize({
        sessionId: 'interactive-explicit-ask',
        tool: 'run_shell',
        input: { command: `python3 -c "print('contained')"` },
        cwd: '/repo',
        projectRoot: '/repo',
        headless: false,
      });
      assert.equal(asked, 1);
      assert.equal(result.decision, 'deny');
    }
  } finally {
    shellSandbox.sandboxAvailable = original;
  }
});
