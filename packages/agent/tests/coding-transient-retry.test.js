'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ToolExecutionController,
  classifyToolError,
} = require('../coding/tool-execution-controller');
const { consumeExecutionGrant } = require('../coding/execution-grant');
const {
  EvidenceLedger,
  auditCompletion,
} = require('../coding/completion-audit');

// Fast in test: the controller supports a test-only fixed-delay override
// (transientRetryDelayMs) instead of eating the real 750-2000ms jittered
// backoff — see tool-execution-controller.js's constructor doc comment.
const FAST_RETRY_DELAY_MS = 5;

function withEnv(key, value, fn) {
  const original = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
}

// ─── classifyToolError (API) ──────────────────────────────────────────────────

test('classifyToolError: incident-shaped auth (EPERM/EACCES on a token-cache/.config path) is transient', () => {
  const err = new Error("EACCES: permission denied, open '/Users/example-test/.config/gws/token-cache.json'");
  assert.deepEqual(classifyToolError(err, null), { transient: true, class: 'auth' });
});

test('classifyToolError: incident-shaped sandbox-cache denial (seatbelt on a cache/tmp write path) is transient', () => {
  const err = new Error('Operation not permitted: sandbox denied write to /tmp/gws-cache/formula-render.tmp');
  assert.deepEqual(classifyToolError(err, null), { transient: true, class: 'sandbox-cache' });
});

test('classifyToolError: ETIMEDOUT/EAGAIN/ECONNRESET transport shapes are transient (timeout)', () => {
  for (const message of ['connect ETIMEDOUT 192.0.2.1:443', 'read EAGAIN', 'socket hang up ECONNRESET']) {
    assert.deepEqual(classifyToolError(new Error(message), null), { transient: true, class: 'timeout' }, message);
  }
});

test('classifyToolError: HTTP 429-shaped messages are transient (rate-limit)', () => {
  const err = new Error('Request failed with status code 429: rate limited, retry later');
  assert.deepEqual(classifyToolError(err, null), { transient: true, class: 'rate-limit' });
});

test('classifyToolError: a terminal error (command not found) is never transient', () => {
  const err = new Error('command not found: fooeybar123');
  assert.deepEqual(classifyToolError(err, null), { transient: false, class: 'terminal' });
});

test('classifyToolError: a structured result.sandbox_denial is NEVER classified transient', () => {
  const result = {
    error: "EACCES: permission denied, sandbox denied write to /tmp/cache/token-cache.json",
    sandbox_denial: { backend: 'seatbelt', blocked_path: '/tmp/cache/token-cache.json' },
  };
  assert.deepEqual(classifyToolError(null, result), { transient: false, class: 'terminal' });
});

test('classifyToolError: a result carrying partial stdout/stderr is never transient, even with a transient-looking message', () => {
  const withStdout = { error: 'ETIMEDOUT after partial output', stdout: 'line1\nline2\n' };
  const withStderr = { error: 'rate limited (429)', stderr: 'partial progress...' };
  assert.deepEqual(classifyToolError(null, withStdout), { transient: false, class: 'terminal' });
  assert.deepEqual(classifyToolError(null, withStderr), { transient: false, class: 'terminal' });
});

// ─── Transient failure recovers with one retry, zero provider calls ─

test('a fake tool failing once with the sandbox-cache error shape then succeeding is retried and recovers, zero provider involvement', async () => {
  await withEnv('MEMDA_TOOL_TRANSIENT_RETRY', undefined, async () => {
    const calls = [];
    const chatStreamCalls = [];
    const controller = new ToolExecutionController({
      handlePermissions: false,
      transientRetryDelayMs: FAST_RETRY_DELAY_MS,
      toolRegistry: {
        async execute(name, input) {
          calls.push({ name, input: { ...input } });
          if (calls.length === 1) {
            throw new Error("EACCES: permission denied, sandbox denied write to /tmp/gws-cache/token-cache.json");
          }
          // A stand-in for "the model/provider would be asked again" — this
          // unit test asserts execute() never calls anything resembling a
          // provider chatStream during the retry.
          return { stdout: 'FORMULA read ok', chatStream: chatStreamCalls.push(1) };
        },
      },
    });

    const result = await controller.execute({
      id: 'ac-4a',
      name: 'run_shell',
      input: { command: 'gws sheets values get FORMULA' },
    });

    assert.equal(calls.length, 2, 'the SAME tool call is re-invoked exactly once');
    assert.equal(result.ok, true);
    assert.equal(result.result.transient, true);
    assert.equal(result.result.attempts, 2);
    assert.equal(result.result.recovered, true);
    assert.equal(chatStreamCalls.length, 1, 'the retry only ever touches the tool layer once — no extra provider-shaped call');
  });
});

test('variant: a transient failure returned as a result (not thrown) is also retried and recovers', async () => {
  await withEnv('MEMDA_TOOL_TRANSIENT_RETRY', undefined, async () => {
    const calls = [];
    const controller = new ToolExecutionController({
      handlePermissions: false,
      transientRetryDelayMs: FAST_RETRY_DELAY_MS,
      toolRegistry: {
        async execute(name, input) {
          calls.push({ name, input: { ...input } });
          if (calls.length === 1) {
            return { error: 'Request failed with status code 429: rate limited' };
          }
          return { stdout: 'ok' };
        },
      },
    });

    const result = await controller.execute({ id: 'ac-4a-result', name: 'run_shell', input: { command: 'x' } });

    assert.equal(calls.length, 2);
    assert.equal(result.ok, true);
    assert.deepEqual(
      { transient: result.result.transient, attempts: result.result.attempts, recovered: result.result.recovered },
      { transient: true, attempts: 2, recovered: true }
    );
  });
});

test('each approved transient retry receives a fresh one-use execution grant', async () => {
  await withEnv('MEMDA_TOOL_TRANSIENT_RETRY', undefined, async () => {
    const grants = [];
    const cwd = process.cwd();
    const input = { command: 'approved-command' };
    const controller = new ToolExecutionController({
      cwd,
      projectRoot: cwd,
      transientRetryDelayMs: FAST_RETRY_DELAY_MS,
      permissionService: {
        async authorize() {
          return {
            decision: 'allow',
            source: 'user',
            decisionId: 'decision-retry',
            permissionContextId: 'permission-retry',
          };
        },
      },
      toolRegistry: {
        async execute(name, finalInput, ctx) {
          grants.push(ctx.executionGrant);
          const consumed = consumeExecutionGrant(ctx.executionGrant, {
            tool: name,
            input: finalInput,
            cwd,
            projectRoot: cwd,
          }, {
            decisionId: 'decision-retry',
            permissionContextId: 'permission-retry',
          });
          if (!consumed.valid) throw new Error(consumed.reason);
          if (grants.length === 1) throw new Error('connect ETIMEDOUT 127.0.0.1:443');
          return { stdout: 'ok' };
        },
      },
    });

    const result = await controller.execute({ id: 'ac-4a-grant', name: 'run_shell', input });

    assert.equal(result.ok, true);
    assert.equal(grants.length, 2);
    assert.notEqual(grants[0].grantId, grants[1].grantId);
  });
});

// ─── Terminal errors and partial-output failures are NEVER retried ──

test('a terminal error (command not found) is invoked exactly once and NOT annotated transient', async () => {
  await withEnv('MEMDA_TOOL_TRANSIENT_RETRY', undefined, async () => {
    const calls = [];
    const controller = new ToolExecutionController({
      handlePermissions: false,
      transientRetryDelayMs: FAST_RETRY_DELAY_MS,
      toolRegistry: {
        async execute(name, input) {
          calls.push({ name, input });
          throw new Error('command not found: fooeybar123');
        },
      },
    });

    const result = await controller.execute({ id: 'ac-4b', name: 'run_shell', input: { command: 'fooeybar123' } });

    assert.equal(calls.length, 1, 'a terminal error is never retried');
    assert.equal(result.ok, false);
    assert.equal(result.result.transient, undefined);
    assert.equal(result.result.attempts, undefined);
  });
});

test('a result with partial stdout is NOT retried even when the error message looks transient', async () => {
  await withEnv('MEMDA_TOOL_TRANSIENT_RETRY', undefined, async () => {
    const calls = [];
    const controller = new ToolExecutionController({
      handlePermissions: false,
      transientRetryDelayMs: FAST_RETRY_DELAY_MS,
      toolRegistry: {
        async execute(name, input) {
          calls.push({ name, input });
          return { error: 'ETIMEDOUT partway through', stdout: 'partial rows already streamed' };
        },
      },
    });

    const result = await controller.execute({ id: 'ac-4b-partial', name: 'run_shell', input: { command: 'x' } });

    assert.equal(calls.length, 1, 'a result carrying partial output is never retried');
    assert.equal(result.ok, false);
    assert.equal(result.result.transient, undefined);
  });
});

// ─── Permission denials never retried; structured sandbox_denial keeps its existing path ───

test('a permission-denied result is never retried', async () => {
  await withEnv('MEMDA_TOOL_TRANSIENT_RETRY', undefined, async () => {
    const executed = [];
    const controller = new ToolExecutionController({
      transientRetryDelayMs: FAST_RETRY_DELAY_MS,
      toolRegistry: {
        async execute(name, input) { executed.push({ name, input }); return { ok: true }; },
      },
      permissionService: {
        async authorize() { return { decision: 'deny', reason: 'policy: rate limited (429) — actually just a deny' }; },
      },
    });

    const result = await controller.execute({ id: 'ac-4c-denied', name: 'run_shell', input: { command: 'x' } });

    assert.equal(result.denied, true);
    assert.equal(executed.length, 0, 'the tool never runs when permission is denied — nothing to retry');
  });
});

test('a structured sandbox_denial takes the EXISTING _recoverSandboxDenial path, not the transient retry', async () => {
  await withEnv('MEMDA_TOOL_TRANSIENT_RETRY', undefined, async () => {
    const executed = [];
    const sandboxRetryAsks = [];
    const controller = new ToolExecutionController({
      transientRetryDelayMs: FAST_RETRY_DELAY_MS,
      toolRegistry: {
        async execute(name, input) {
          executed.push({ ...input });
          if (executed.length === 1) {
            return {
              error: "blocked by Memda's write sandbox (seatbelt)",
              sandbox_denial: {
                backend: 'seatbelt',
                blocked_path: '/outside/cache/token-cache.json',
                writable_roots: [],
                approval_options: [{ action: 'retry_unsandboxed', label: 'Retry unsandboxed' }],
              },
            };
          }
          return { stdout: 'ok' };
        },
      },
      permissionService: {
        async authorize(request) {
          if (request.tool === 'sandbox_retry') {
            sandboxRetryAsks.push(request);
            return { decision: 'allow', source: 'user', sandboxAction: 'retry_unsandboxed' };
          }
          return { decision: 'allow', source: 'test' };
        },
      },
    });

    const result = await controller.execute({
      id: 'ac-4c-sandbox',
      name: 'run_shell',
      input: { command: 'tool-that-writes /outside/cache/token-cache.json' },
    }, { confineWrites: true });

    assert.equal(result.ok, true);
    assert.equal(executed.length, 2, 'exactly one recovery re-invocation, via the existing sandbox-denial path');
    assert.equal(sandboxRetryAsks.length, 1, 'the existing _recoverSandboxDenial ask path ran — not the transient retry');
    assert.equal(result.result.transient, undefined, 'the transient annotation never applies to a structured sandbox_denial');
  });
});

// ─── Flag-off: execute() legacy behavior byte-identical ───────────────────

test('flag off (MEMDA_TOOL_TRANSIENT_RETRY=0): a transient-shaped failure is invoked exactly once, unannotated (legacy)', async () => {
  await withEnv('MEMDA_TOOL_TRANSIENT_RETRY', '0', async () => {
    const calls = [];
    const controller = new ToolExecutionController({
      handlePermissions: false,
      transientRetryDelayMs: FAST_RETRY_DELAY_MS,
      toolRegistry: {
        async execute(name, input) {
          calls.push({ name, input });
          throw new Error("EACCES: permission denied, open '/Users/example-test/.config/gws/token-cache.json'");
        },
      },
    });

    const result = await controller.execute({ id: 'flag-off', name: 'run_shell', input: { command: 'x' } });

    assert.equal(calls.length, 1, 'flag off: single attempt, byte-identical to the pre-retry legacy behavior');
    assert.equal(result.ok, false);
    assert.equal(result.result.transient, undefined);
    assert.equal(result.result.attempts, undefined);
    assert.match(result.result.error, /EACCES/);
  });
});

// ─── Audit treats a first-strike, transient-shaped surrender as unmet ─

function makeRequirement(text) {
  return { id: 'req_1', text, status: 'open', evidenceRefs: [] };
}

test('an Unsolved/Blocked bullet naming a sandbox permission error, with ONE recorded transient tool_failure, yields not_done/premature_surrender', async () => {
  await withEnv('MEMDA_TOOL_TRANSIENT_RETRY', undefined, () => {
    const requirement = makeRequirement('Confirm whether the FORMULA cell is a formula or a hardcoded value.');
    const finalAnswer = "**Unsolved / Blocked**\n- Couldn't verify whether the FORMULA cell is a formula or a hardcoded value — the gws token cache hit a sandbox permission error partway through, so the read failed.";
    const ledger = new EvidenceLedger();
    ledger.recordToolFailure('run_shell', 'hash-attempt-1', true);

    const audit = auditCompletion([requirement], ledger, { finalAnswer });

    assert.equal(audit.unproven.length, 1);
    assert.equal(audit.unproven[0].verdict, 'not_done');
    assert.match(audit.unproven[0].why, /premature_surrender/);
  });
});

test('the SAME shape with TWO distinct recorded failed attempts leaves the legacy verdict unchanged', async () => {
  await withEnv('MEMDA_TOOL_TRANSIENT_RETRY', undefined, () => {
    const requirement = makeRequirement('Confirm whether the FORMULA cell is a formula or a hardcoded value.');
    const finalAnswer = "**Unsolved / Blocked**\n- Couldn't verify whether the FORMULA cell is a formula or a hardcoded value — the gws token cache hit a sandbox permission error partway through, so the read failed.";
    const ledger = new EvidenceLedger();
    ledger.recordToolFailure('run_shell', 'hash-attempt-1', true);
    ledger.recordToolFailure('run_shell', 'hash-attempt-2', true);

    const audit = auditCompletion([requirement], ledger, { finalAnswer });

    assert.equal(audit.unproven.length, 1);
    assert.equal(audit.unproven[0].verdict, 'not_done');
    assert.equal(audit.unproven[0].why, 'the final answer declares this requirement unresolved');
    assert.doesNotMatch(audit.unproven[0].why, /premature_surrender/);
  });
});

test('a non-transient-shaped Blocked declaration is never relabeled premature_surrender', async () => {
  await withEnv('MEMDA_TOOL_TRANSIENT_RETRY', undefined, () => {
    const requirement = makeRequirement('Migrate the legacy payments table to the new schema.');
    const finalAnswer = "**Unsolved / Blocked**\n- Couldn't migrate the legacy payments table to the new schema — the destination schema is still undecided and only the user can pick one.";
    const ledger = new EvidenceLedger();

    const audit = auditCompletion([requirement], ledger, { finalAnswer });

    assert.equal(audit.unproven.length, 1);
    assert.equal(audit.unproven[0].verdict, 'not_done');
    assert.equal(audit.unproven[0].why, 'the final answer declares this requirement unresolved');
  });
});

test('flag off (MEMDA_TOOL_TRANSIENT_RETRY=0): the transient-excuse relabeling never applies (legacy audit)', async () => {
  await withEnv('MEMDA_TOOL_TRANSIENT_RETRY', '0', () => {
    const requirement = makeRequirement('Confirm whether the FORMULA cell is a formula or a hardcoded value.');
    const finalAnswer = "**Unsolved / Blocked**\n- Couldn't verify whether the FORMULA cell is a formula or a hardcoded value — the gws token cache hit a sandbox permission error partway through, so the read failed.";
    const ledger = new EvidenceLedger();
    ledger.recordToolFailure('run_shell', 'hash-attempt-1', true);

    const audit = auditCompletion([requirement], ledger, { finalAnswer });

    assert.equal(audit.unproven.length, 1);
    assert.equal(audit.unproven[0].why, 'the final answer declares this requirement unresolved');
  });
});
