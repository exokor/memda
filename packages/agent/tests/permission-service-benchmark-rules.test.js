'use strict';

// headlessPolicy: 'rules'.
//
// Under `benchmark: true`, coding-orchestrator.js used to always resolve
// headlessPolicy to 'allow', which meant an explicit permission rule that
// matched a request (including a rule that DENIES it) fell through to the
// residual branch of PermissionService#authorize() and was returned as
// 'allow' — discarding the very rule a benchmark run should be testing.
//
// 'rules' fixes that: on the residual branch ONLY, when the evaluator
// reports a matchedRule, that rule's own verdict wins. When no rule
// matched, 'rules' behaves exactly like 'allow' (today's benchmark default).
//
// These tests construct PermissionService directly with an injected
// evaluatePermission() so each branch (destructive / sandboxable-shell /
// residual) can be driven in isolation, matching the pattern already used
// in tests/permission-service-sandbox.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const { PermissionService } = require('../coding/permission-service');
const shellSandbox = require('../coding/shell-sandbox');

function withSandboxAvailability(value, fn) {
  const original = shellSandbox.sandboxAvailable;
  shellSandbox.sandboxAvailable = () => value;
  return Promise.resolve().then(fn).finally(() => {
    shellSandbox.sandboxAvailable = original;
  });
}

function ruleId(rule) {
  return `${rule.permission || ''}:${rule.pattern || ''}:${rule.action || ''}`;
}

// ── 'rules' + a matched DENY rule ────────────────────────────

// IMPORTANT — which states are actually reachable here.
// tools/permission-checker.js sets `decision` FROM `rule.action` (:417, :423,
// :429, :435, :441). So in production:
//   a DENY rule  -> decision 'deny'  -> permission-service.js returns early at
//                   the `evaluated.decision === 'deny'` block, with
//                   structuredRuleDeny. It NEVER reaches the headless branch.
//   an ALLOW rule -> decision 'allow' -> `continue`s. Also never reaches it.
//   an ASK rule   -> decision 'ask' WITH matchedRule set -> reaches the headless
//                   branch (sandboxableShell is false because a rule matched).
// A test that stubs `decision:'ask'` alongside a rule whose action is 'deny' or
// 'allow' is therefore asserting against a state the system cannot produce.
// The tests below only construct reachable states.

test("'rules' + matched ASK rule ⇒ deny, carries rule id, structured denial present", async () => {
  await withSandboxAvailability(false, async () => {
    // An explicit rule said this must be asked, and headless has nobody to ask.
    // Under 'allow' this is silently approved — that is the defect 'rules' fixes.
    const matchedRule = { permission: 'bash', pattern: 'npm publish *', action: 'ask' };
    const service = new PermissionService({
      timeoutMs: 5000,
      headlessPolicy: 'rules',
      evaluatePermission: async () => ({
        decision: 'ask',
        source: 'rules',
        class: 'unlisted_ask',
        reason: 'explicit rule',
        matchedRule,
      }),
    });
    const result = await service.authorize({
      sessionId: 's', tool: 'run_shell', input: { command: 'npm publish' }, cwd: '/repo', headless: true,
    });
    assert.equal(result.decision, 'deny');
    assert.equal(result.matched, true);
    assert.equal(result.ruleId, ruleId(matchedRule));
    // Structured denial payload must be present — the 'allow' suppression
    // branch must NOT be taken.
    assert.equal(result.code, 'MEMDA_PERMISSION_RULE_DENY');
    assert.deepEqual(result.matched_rule, matchedRule);
  });
});

test("the SAME matched ASK rule is auto-approved under 'allow' — the defect 'rules' exists to fix", async () => {
  await withSandboxAvailability(false, async () => {
    const matchedRule = { permission: 'bash', pattern: 'npm publish *', action: 'ask' };
    const make = (headlessPolicy) => new PermissionService({
      timeoutMs: 5000,
      headlessPolicy,
      evaluatePermission: async () => ({
        decision: 'ask', source: 'rules', class: 'unlisted_ask', reason: 'explicit rule', matchedRule,
      }),
    });
    const req = { sessionId: 's', tool: 'run_shell', input: { command: 'npm publish' }, cwd: '/repo', headless: true };
    assert.equal((await make('allow').authorize(req)).decision, 'allow');
    assert.equal((await make('rules').authorize(req)).decision, 'deny');
  });
});

test('a real DENY rule returns early and is honoured under EVERY policy, including allow', async () => {
  // Guards the premise above: denies were never overridden by benchmark runs,
  // so 'rules' must not claim credit for fixing that.
  for (const headlessPolicy of ['allow', 'reject', 'rules']) {
    await withSandboxAvailability(false, async () => {
      const matchedRule = { permission: 'bash', pattern: 'rm -rf *', action: 'deny' };
      const service = new PermissionService({
        timeoutMs: 5000,
        headlessPolicy,
        evaluatePermission: async () => ({
          decision: 'deny', source: 'rules', class: 'rule_deny', reason: 'denied by rule', matchedRule,
        }),
      });
      const result = await service.authorize({
        sessionId: 's', tool: 'run_shell', input: { command: 'rm -rf /' }, cwd: '/repo', headless: true,
      });
      assert.equal(result.decision, 'deny', `policy=${headlessPolicy}`);
      assert.equal(result.source, 'rules', `policy=${headlessPolicy}`);
    });
  }
});

// ── 'rules' + no matched rule, non-destructive, non-sandboxable ─

test("'rules' + no matched rule, non-sandboxable ⇒ allow (same as today's 'allow' policy)", async () => {
  await withSandboxAvailability(false, async () => {
    const service = new PermissionService({
      timeoutMs: 5000,
      headlessPolicy: 'rules',
      evaluatePermission: async () => ({
        decision: 'ask', source: 'allowlist', class: 'unlisted_ask', reason: 'unlisted', matchedRule: null,
      }),
    });
    const result = await service.authorize({
      sessionId: 's', tool: 'run_shell', input: { command: 'definitely-unlisted --help' }, cwd: '/repo', headless: true,
    });
    assert.equal(result.decision, 'allow');
    assert.equal(result.matched, undefined);
    assert.equal(result.ruleId, undefined);
  });
});

// ── 'rules' + destructive_ask ⇒ still hard deny, policy ignored ─

test("'rules' + destructive_ask ⇒ structured hard deny regardless of policy", async () => {
  await withSandboxAvailability(false, async () => {
    const service = new PermissionService({
      timeoutMs: 5000,
      headlessPolicy: 'rules',
      evaluatePermission: async () => ({
        decision: 'ask', source: 'destructive', class: 'destructive_ask', reason: 'rm is destructive', matchedRule: null,
      }),
    });
    const result = await service.authorize({
      sessionId: 's', tool: 'run_shell', input: { command: 'rm -rf foo' }, cwd: '/repo', headless: true,
    });
    assert.equal(result.decision, 'deny');
    assert.equal(result.code, 'MEMDA_SHELL_DESTRUCTIVE_ASK');
  });
});

// ── REGRESSION (load-bearing): 'allow' and 'reject' unchanged ──
//
// Covers all three table rows for both pre-existing policies:
// destructive / sandboxable-shell / residual. Run verbatim against the
// unmodified file first (baseline), then again after the 'rules' change —
// both runs must PASS with identical assertions.

for (const headlessPolicy of ['allow', 'reject']) {
  test(`regression: headlessPolicy '${headlessPolicy}' — destructive path unchanged`, async () => {
    await withSandboxAvailability(false, async () => {
      const service = new PermissionService({
        timeoutMs: 5000,
        headlessPolicy,
        evaluatePermission: async () => ({
          decision: 'ask', source: 'destructive', class: 'destructive_ask', reason: 'rm is destructive', matchedRule: null,
        }),
      });
      const result = await service.authorize({
        sessionId: 's', tool: 'run_shell', input: { command: 'rm -rf foo' }, cwd: '/repo', headless: true,
      });
      // Destructive is never auto-allowed headlessly, regardless of policy.
      assert.equal(result.decision, 'deny');
      assert.equal(result.source, 'destructive');
      assert.equal(result.code, 'MEMDA_SHELL_DESTRUCTIVE_ASK');
      assert.equal(result.matched, undefined);
      assert.equal(result.ruleId, undefined);
    });
  });

  test(`regression: headlessPolicy '${headlessPolicy}' — sandboxable-shell path unchanged`, async () => {
    await withSandboxAvailability(true, async () => {
      const service = new PermissionService({
        timeoutMs: 5000,
        headlessPolicy,
        evaluatePermission: async () => ({
          decision: 'ask', source: 'allowlist', class: 'unlisted_ask', reason: 'unlisted', matchedRule: null,
        }),
      });
      const result = await service.authorize({
        sessionId: 's', tool: 'run_shell', input: { command: 'sips --help' }, cwd: '/repo', headless: true,
      });
      // Sandboxable shell is allow-contained regardless of policy.
      assert.equal(result.decision, 'allow');
      assert.equal(result.source, 'sandbox');
      assert.equal(result.requireContainment, process.env.MEMDA_SANDBOX_HONESTY !== '0');
      assert.equal(result.matched, undefined);
      assert.equal(result.ruleId, undefined);
    });
  });

  test(`regression: headlessPolicy '${headlessPolicy}' — residual path (no matched rule) unchanged`, async () => {
    await withSandboxAvailability(false, async () => {
      const service = new PermissionService({
        timeoutMs: 5000,
        headlessPolicy,
        evaluatePermission: async () => ({
          decision: 'ask', source: 'allowlist', class: 'unlisted_ask', reason: 'unlisted', matchedRule: null,
        }),
      });
      const result = await service.authorize({
        sessionId: 's', tool: 'run_shell', input: { command: 'definitely-unlisted --help' }, cwd: '/repo', headless: true,
      });
      if (headlessPolicy === 'allow') {
        assert.equal(result.decision, 'allow');
        assert.equal(result.code, undefined);
      } else {
        assert.equal(result.decision, 'deny');
        assert.equal(result.code, 'MEMDA_SHELL_UNLISTED_DENIED');
        assert.equal(result.needs_attention, true);
      }
      assert.equal(result.matched, undefined);
      assert.equal(result.ruleId, undefined);
    });
  });
}

// ── MEMDA_BENCH_PERMISSION_RULES=0 + benchmark:true ⇒ 'allow' ──
//
// coding-orchestrator.js does not export the headlessPolicy resolution
// expression (it is inline where PermissionService is constructed), so this
// mirrors that exact expression (coding-orchestrator.js, PermissionService
// construction site) rather than driving the whole orchestrator.
function resolveBenchmarkHeadlessPolicy(opts) {
  return opts.headlessPolicy
    || (opts.benchmark
      ? (process.env.MEMDA_BENCH_PERMISSION_RULES !== '0' ? 'rules' : 'allow')
      : 'reject');
}

test('MEMDA_BENCH_PERMISSION_RULES=0 + benchmark:true resolves headlessPolicy to allow', () => {
  const original = process.env.MEMDA_BENCH_PERMISSION_RULES;
  process.env.MEMDA_BENCH_PERMISSION_RULES = '0';
  try {
    assert.equal(resolveBenchmarkHeadlessPolicy({ benchmark: true }), 'allow');
  } finally {
    if (original === undefined) delete process.env.MEMDA_BENCH_PERMISSION_RULES;
    else process.env.MEMDA_BENCH_PERMISSION_RULES = original;
  }
});

test('benchmark:true with the flag unset (default-ON) resolves headlessPolicy to rules', () => {
  const original = process.env.MEMDA_BENCH_PERMISSION_RULES;
  delete process.env.MEMDA_BENCH_PERMISSION_RULES;
  try {
    assert.equal(resolveBenchmarkHeadlessPolicy({ benchmark: true }), 'rules');
  } finally {
    if (original === undefined) delete process.env.MEMDA_BENCH_PERMISSION_RULES;
    else process.env.MEMDA_BENCH_PERMISSION_RULES = original;
  }
});

test('non-benchmark runs keep the reject default; explicit headlessPolicy always wins', () => {
  assert.equal(resolveBenchmarkHeadlessPolicy({}), 'reject');
  assert.equal(resolveBenchmarkHeadlessPolicy({ benchmark: true, headlessPolicy: 'allow' }), 'allow');
});
