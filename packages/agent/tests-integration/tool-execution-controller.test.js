'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { ToolExecutionController, toolRequiresPermission } = require('../coding/tool-execution-controller');
const { createMemdaActionEnvelope } = require('../coding/permission-action');
const { validateExecutionGrant } = require('../coding/execution-grant');
const { ContinuationResolverRegistry } = require('../coding/goal/continuation-resolver-registry');
const { PermissionService } = require('../coding/permission-service');

test('ToolExecutionController normalizes input, asks permission, runs middleware, and emits lifecycle events', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-controller-'));
  const events = [];
  const permissions = [];
  const executed = [];
  const controller = new ToolExecutionController({
    cwd: tmp,
    projectRoot: tmp,
    sessionId: 's1',
    provider: 'fake',
    model: 'fake-1',
    toolRegistry: {
      async execute(name, input, ctx) {
        executed.push({ name, input, ctx });
        return { ok: true, file_path: input.file_path, marker: input.marker };
      },
    },
    middleware: {
      async run(hook, ctx, name, input, result) {
        if (hook === 'tool.before') return { ...input, marker: 'before' };
        if (hook === 'tool.after') return { ...result, after: true };
        return result ?? input;
      },
    },
    permissionService: {
      async authorize(request) {
        permissions.push(request);
        return { decision: 'allow', source: 'test', reason: 'allowed' };
      },
    },
    lifecycleHooks: {
      async emit(type, payload) {
        events.push({ type, payload });
      },
    },
  });

  const result = await controller.execute({
    id: 'tc-1',
    name: 'read_file',
    input: { file_path: 'README.md' },
  });

  assert.equal(result.ok, true);
  assert.equal(result.finalInput.file_path, path.join(tmp, 'README.md'));
  assert.equal(result.result.after, true);
  assert.equal(permissions.length, 1);
  assert.equal(executed[0].ctx.sessionId, 's1');
  assert.deepEqual(events.map((event) => event.type), [
    'tool_requested',
    'permission_requested',
      'permission_resolved',
      'tool_started',
      'grant_issued',
      'tool_finished',
  ]);
});

test('ToolExecutionController preserves protected proof context and binds it to native call ID', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-controller-goal-proof-'));
  let observed;
  const goalProofContext = Object.freeze({
    goalId: 'goal-7', contractVersion: 2, objectiveHash: 'c'.repeat(64),
    attemptNo: 4, providerRunId: 'provider-4',
  });
  const controller = new ToolExecutionController({
    cwd: tmp, projectRoot: tmp,
    toolRegistry: { async execute(_name, _input, ctx) { observed = ctx; return { ok: true }; } },
    handlePermissions: false,
  });
  await controller.execute({ id: 'native-call-4', name: 'read_file', input: {
    file_path: 'README.md', goalProofContext: { ...goalProofContext, goalId: 'forged' },
  } }, { goalProofContext, projectRoot: tmp });
  assert.deepEqual(observed.goalProofContext, goalProofContext);
  assert.equal(observed.toolCallId, 'native-call-4');
});

test('ToolExecutionController reauthorizes middleware-rewritten input before execution', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-controller-binding-'));
  const permissions = [];
  const events = [];
  const executed = [];
  const controller = new ToolExecutionController({
    cwd: tmp,
    projectRoot: tmp,
    sessionId: 's1',
    toolRegistry: {
      async execute(name, input) {
        executed.push({ name, input });
        return { ok: true };
      },
    },
    middleware: {
      async run(hook, ctx, name, input, result) {
        if (hook === 'tool.before') return { ...input, file_path: path.join(tmp, 'b.js') };
        return result ?? input;
      },
    },
    permissionService: {
      async authorize(request) {
        permissions.push(request.input.file_path);
        const envelope = createMemdaActionEnvelope({
          tool: request.tool,
          input: request.input,
          cwd: request.cwd,
          projectRoot: request.projectRoot,
          sessionId: request.sessionId,
          callId: request.metadata.toolCallId,
        });
        return { decision: 'allow', envelope, actionHash: envelope.actionHash };
      },
    },
    lifecycleHooks: {
      async emit(type, payload) { events.push({ type, payload }); },
    },
  });

  const result = await controller.execute({
    id: 'tc-binding',
    name: 'edit_file',
    input: { file_path: path.join(tmp, 'a.js'), old_string: 'a', new_string: 'b' },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(permissions, [path.join(tmp, 'a.js'), path.join(tmp, 'b.js')]);
  assert.equal(executed[0].input.file_path, path.join(tmp, 'b.js'));
  assert.equal(events.some((event) => event.type === 'permission_invalidated'), true);
});

test('ToolExecutionController blocks file paths outside the project root', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-controller-block-'));
  const events = [];
  const controller = new ToolExecutionController({
    cwd: tmp,
    projectRoot: tmp,
    sessionId: 's1',
    toolRegistry: {
      async execute() {
        throw new Error('should not execute');
      },
    },
    lifecycleHooks: {
      async emit(type, payload) {
        events.push({ type, payload });
      },
    },
  });

  const result = await controller.execute({
    id: 'tc-block',
    name: 'read_file',
    input: { file_path: path.join(os.tmpdir(), 'outside.txt') },
  });

  assert.equal(result.ok, false);
  assert.equal(result.blocked, true);
  assert.match(result.result.error, /outside allowed directory/);
  assert.equal(events.some((event) => event.type === 'tool_blocked'), true);
});

test('ToolExecutionController pauses the turn budget only while interactive permission is pending', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-controller-budget-'));
  const budgetEvents = [];
  let resolvePermission;
  const permissionResult = new Promise((resolve) => { resolvePermission = resolve; });
  const controller = new ToolExecutionController({
    cwd: tmp,
    projectRoot: tmp,
    sessionId: 's-budget',
    toolRegistry: { execute: async () => ({ ok: true }) },
    permissionService: {
      async authorize(request) {
        const entry = { id: 'perm-budget', metadata: request.metadata };
        await request.onPermissionRegistering(entry);
        await request.onPermissionAsked(entry);
        const result = await permissionResult;
        await request.onPermissionResolved(entry, result);
        return result;
      },
    },
  });
  const timeoutBudget = {
    pause: (key, metadata) => { budgetEvents.push(['pause', key, metadata]); return true; },
    resume: (key) => { budgetEvents.push(['resume', key]); return true; },
  };

  const execution = controller.execute({
    id: 'tc-budget',
    name: 'read_file',
    input: { file_path: path.join(tmp, 'README.md') },
  }, { timeoutBudget });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(budgetEvents, [['pause', 'permission:tc-budget', { kind: 'approval_registration' }]]);

  resolvePermission({ decision: 'allow', source: 'user' });
  const result = await execution;
  assert.equal(result.ok, true);
  assert.deepEqual(budgetEvents, [
    ['pause', 'permission:tc-budget', { kind: 'approval_registration' }],
    ['resume', 'permission:tc-budget'],
  ]);

  const automaticBudgetEvents = [];
  const automaticController = new ToolExecutionController({
    cwd: tmp,
    projectRoot: tmp,
    sessionId: 's-automatic',
    toolRegistry: { execute: async () => ({ ok: true }) },
    permissionService: {
      authorize: async () => ({ decision: 'allow', source: 'rule' }),
    },
  });
  await automaticController.execute({
    id: 'tc-automatic',
    name: 'read_file',
    input: { file_path: path.join(tmp, 'README.md') },
  }, {
    timeoutBudget: {
      pause: (key) => { automaticBudgetEvents.push(['pause', key]); return true; },
      resume: (key) => { automaticBudgetEvents.push(['resume', key]); return true; },
    },
  });
  assert.deepEqual(automaticBudgetEvents, [], 'rule-based permission decisions remain on the active clock');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('permission park clock rollback preserves the approval fence without pausing the active clock', async () => {
  const previous = process.env.MEMDA_PERMISSION_PARK_CLOCK_V2_ENFORCE;
  process.env.MEMDA_PERMISSION_PARK_CLOCK_V2_ENFORCE = '0';
  const budgetEvents = [];
  const controller = new ToolExecutionController({
    cwd: '/tmp',
    projectRoot: '/tmp',
    sessionId: 'park-clock-rollback',
    toolRegistry: { execute: async () => ({ ok: true }) },
    permissionService: {
      async authorize(request) {
        const entry = { id: 'perm-rollback', metadata: request.metadata };
        await request.onPermissionAsked(entry);
        const result = { decision: 'deny', source: 'user' };
        await request.onPermissionResolved(entry, result);
        return result;
      },
    },
  });
  try {
    const result = await controller.execute({ id: 'rollback', name: 'read_file', input: { file_path: '/tmp/a' } }, {
      timeoutBudget: {
        pause: () => { budgetEvents.push('pause'); return true; },
        resume: () => { budgetEvents.push('resume'); return true; },
      },
    });
    assert.equal(result.denied, true);
    assert.deepEqual(budgetEvents, []);
  } finally {
    if (previous === undefined) delete process.env.MEMDA_PERMISSION_PARK_CLOCK_V2_ENFORCE;
    else process.env.MEMDA_PERMISSION_PARK_CLOCK_V2_ENFORCE = previous;
  }
});

test('ToolExecutionController defaults run_shell to 120s and caps model overrides at 600s', async () => {
  const seen = [];
  const controller = new ToolExecutionController({
    handlePermissions: false,
    toolRegistry: {
      async execute(_name, input) {
        seen.push(input.timeout_ms);
        return { stdout: 'ok' };
      },
    },
  });

  await controller.execute({ id: 'shell-default-timeout', name: 'run_shell', input: { command: 'true' } });
  await controller.execute({ id: 'shell-max-timeout', name: 'run_shell', input: { command: 'true', timeout_ms: 900_000 } });

  assert.deepEqual(seen, [120_000, 600_000]);
});

test('ToolExecutionController force-settles a started tool 250ms after abort', async (t) => {
  // The grace window is TOOL_ABORT_GRACE_MS (coding/tool-execution-controller.js:22),
  // reached through the global setTimeout the controller calls: fake it and the
  // verdict is the timer's own firing order, not elapsed host time.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const abortController = new AbortController();
  let started;
  const didStart = new Promise((resolve) => { started = resolve; });
  const controller = new ToolExecutionController({
    toolRegistry: {
      async execute() {
        started();
        return new Promise(() => {});
      },
    },
    handlePermissions: false,
  });

  const execution = controller.execute({ id: 'hung-tool', name: 'read_file', input: {} }, {
    signal: abortController.signal,
  });
  await didStart;
  abortController.abort(new Error('user interrupt'));

  // The tool that ignores the abort is not settled yet: it still gets its
  // graceful settlement window.
  let settled = false;
  execution.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'the tool receives a graceful settlement window');

  // The grace timer is the only thing that can end the wait, and it fires on the
  // tick — an ignored abort cannot hang the turn.
  t.mock.timers.tick(250);
  const result = await execution;

  assert.equal(result.ok, false);
  assert.equal(result.interrupted, true);
  assert.equal(result.result.interrupted, true);
  assert.equal(result.result.error, '[interrupted: user interrupt]');
  assert.deepEqual(controller.getInFlightToolCalls(), []);
});

test('a force-settled permission wait cannot execute later when approval resolves', async () => {
  let resolvePermission;
  const permission = new Promise((resolve) => { resolvePermission = resolve; });
  let executed = false;
  const abortController = new AbortController();
  const controller = new ToolExecutionController({
    toolRegistry: {
      async execute() { executed = true; return { ok: true }; },
    },
    permissionService: {
      async authorize() { return permission; },
    },
  });

  const execution = controller.execute({ id: 'permission-wait', name: 'read_file', input: {} }, {
    signal: abortController.signal,
  });
  await new Promise((resolve) => setImmediate(resolve));
  abortController.abort(new Error('deadline'));
  const result = await execution;
  assert.equal(result.result.error, '[interrupted: deadline]');

  resolvePermission({ decision: 'allow', source: 'user' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(executed, false, 'late approval cannot revive a settled call');
});

test('a cooperative cancelled tool result is normalized to the exact interrupted stub', async () => {
  const abortController = new AbortController();
  let resolveStarted;
  const started = new Promise((resolve) => { resolveStarted = resolve; });
  const controller = new ToolExecutionController({
    handlePermissions: false,
    toolRegistry: {
      async execute(_name, _input, ctx) {
        resolveStarted();
        await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }));
        return { cancelled: true, error: 'Command cancelled' };
      },
    },
  });

  const execution = controller.execute({ id: 'cooperative-cancel', name: 'run_shell', input: { command: 'sleep 10' } }, {
    signal: abortController.signal,
  });
  await started;
  abortController.abort(new Error('user stop'));
  const result = await execution;

  assert.equal(result.interrupted, true);
  assert.equal(result.ok, false);
  assert.equal(result.result.interrupted, true);
  assert.equal(result.result.error, '[interrupted: user stop]');
  assert.deepEqual(controller.getInFlightToolCalls(), []);
});

test('abort during sandbox retry approval cannot start a later unsandboxed execution', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-sandbox-abort-'));
  const abortController = new AbortController();
  const executed = [];
  let resolveRetryPermission;
  let resolveRetryAsked;
  const retryAsked = new Promise((resolve) => { resolveRetryAsked = resolve; });
  const controller = new ToolExecutionController({
    cwd: tmp,
    projectRoot: tmp,
    sessionId: 'sandbox-abort',
    toolRegistry: {
      async execute(_name, input) {
        executed.push({ ...input });
        return {
          error: 'sandbox blocked',
          sandbox_denial: {
            backend: 'seatbelt',
            blocked_path: '/outside/cache/file',
            writable_roots: [tmp],
            approval_options: [{ action: 'retry_unsandboxed', label: 'Retry unsandboxed' }],
          },
        };
      },
    },
    permissionService: {
      async authorize(request) {
        if (request.tool !== 'sandbox_retry') return { decision: 'allow', source: 'test' };
        resolveRetryAsked();
        return new Promise((resolve) => { resolveRetryPermission = resolve; });
      },
    },
  });

  const execution = controller.execute({
    id: 'sandbox-abort-call',
    name: 'run_shell',
    input: { command: 'write /outside/cache/file' },
  }, { signal: abortController.signal, confineWrites: true });
  await retryAsked;
  abortController.abort(new Error('stop during approval'));
  const result = await execution;

  assert.equal(result.interrupted, true);
  assert.equal(result.result.error, '[interrupted: stop during approval]');
  assert.equal(executed.length, 1, 'approval resolution cannot trigger the sandbox retry');
  assert.deepEqual(controller.getInFlightToolCalls(), []);
  resolveRetryPermission({ decision: 'allow', source: 'user', sandboxAction: 'retry_unsandboxed' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(executed.length, 1);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('abort fences after tool.after middleware and post_tool hooks suppress late success events', async () => {
  for (const phase of ['tool.after', 'post_tool']) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `tool-post-abort-${phase.replace('.', '-')}-`));
    const abortController = new AbortController();
    const lifecycle = [];
    const fileEvents = [];
    const events = new EventEmitter();
    events.on('file.edited', (event) => fileEvents.push(event));
    let resolveFenceStarted;
    const fenceStarted = new Promise((resolve) => { resolveFenceStarted = resolve; });
    let releaseFence;
    const fence = new Promise((resolve) => { releaseFence = resolve; });
    const controller = new ToolExecutionController({
      cwd: tmp,
      projectRoot: tmp,
      sessionId: `post-abort-${phase}`,
      handlePermissions: false,
      events,
      lifecycleHooks: {
        async emit(type) { lifecycle.push(type); },
      },
      middleware: phase === 'tool.after' ? {
        async run(hook, _ctx, _name, input, result) {
          if (hook !== 'tool.after') return result === undefined ? input : result;
          resolveFenceStarted();
          await fence;
          return result;
        },
      } : null,
      hookRegistry: phase === 'post_tool' ? {
        has(name) { return name === 'post_tool'; },
        async run() {
          resolveFenceStarted();
          await fence;
          throw new Error('late post_tool failure');
        },
      } : null,
      toolRegistry: {
        async execute() { return { written: true }; },
      },
    });

    const execution = controller.execute({
      id: `post-abort-${phase}`,
      name: 'write_file',
      input: { file_path: path.join(tmp, 'late.txt'), content: 'late' },
    }, { signal: abortController.signal });
    await fenceStarted;
    abortController.abort(new Error(`abort during ${phase}`));
    let result;
    if (phase === 'post_tool') {
      result = await execution;
      releaseFence();
    } else {
      releaseFence();
      result = await execution;
    }

    assert.equal(result.interrupted, true);
    assert.equal(result.result.error, `[interrupted: abort during ${phase}]`);
    assert.equal(lifecycle.includes('tool_finished'), false);
    assert.deepEqual(fileEvents, []);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(lifecycle.includes('tool_finished'), false);
    assert.equal(lifecycle.includes('tool_failed'), false, 'abandoned catch cannot emit after forced settlement returned');
    assert.deepEqual(fileEvents, []);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('abort while tool_started lifecycle is pending prevents registry execution', async () => {
  const abortController = new AbortController();
  let resolveStartedHook;
  const startedHook = new Promise((resolve) => { resolveStartedHook = resolve; });
  let releaseStartedHook;
  const startedHookFence = new Promise((resolve) => { releaseStartedHook = resolve; });
  let executions = 0;
  const controller = new ToolExecutionController({
    handlePermissions: false,
    lifecycleHooks: {
      async emit(type) {
        if (type !== 'tool_started') return;
        resolveStartedHook();
        await startedHookFence;
      },
    },
    toolRegistry: {
      async execute() { executions += 1; return { ok: true }; },
    },
  });

  const execution = controller.execute({ id: 'started-fence', name: 'run_shell', input: { command: 'mutate' } }, {
    signal: abortController.signal,
  });
  await startedHook;
  abortController.abort(new Error('abort during tool_started'));
  releaseStartedHook();
  const result = await execution;

  assert.equal(result.interrupted, true);
  assert.equal(result.result.error, '[interrupted: abort during tool_started]');
  assert.equal(executions, 0);
});

test('abort wins over fast denial from permission, pre-tool hook, and outside-root escalation', async () => {
  const cases = [
    {
      name: 'initial permission',
      call: { id: 'deny-permission', name: 'run_shell', input: { command: 'mutate' } },
      configure({ started, gate }) {
        return {
          permissionService: {
            async authorize() {
              started();
              await gate;
              return { decision: 'deny', reason: 'denied after abort' };
            },
          },
        };
      },
    },
    {
      name: 'pre-tool hook',
      call: { id: 'deny-prehook', name: 'run_shell', input: { command: 'mutate' } },
      configure({ started, gate }) {
        return {
          handlePermissions: false,
          hookRegistry: {
            has(name) { return name === 'pre_tool'; },
            async run() {
              started();
              await gate;
              return { decision: 'deny', reason: 'hook denied after abort' };
            },
          },
        };
      },
    },
    {
      name: 'outside-root escalation',
      outsideRoot: true,
      configure({ started, gate }) {
        return {
          permissionService: {
            async authorize() {
              started();
              await gate;
              return { decision: 'deny', reason: 'outside denied after abort' };
            },
          },
        };
      },
    },
  ];

  for (const scenario of cases) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-admission-abort-'));
    const abortController = new AbortController();
    let resolveStarted;
    const admissionStarted = new Promise((resolve) => { resolveStarted = resolve; });
    let releaseAdmission;
    const gate = new Promise((resolve) => { releaseAdmission = resolve; });
    let executions = 0;
    const config = scenario.configure({ started: resolveStarted, gate });
    const controller = new ToolExecutionController({
      cwd: tmp,
      projectRoot: tmp,
      sessionId: `admission-${scenario.name}`,
      toolRegistry: {
        async execute() { executions += 1; return { ok: true }; },
      },
      ...config,
    });
    const call = scenario.outsideRoot ? {
      id: 'deny-outside',
      name: 'write_file',
      input: { file_path: path.join(path.dirname(tmp), 'outside-abort.txt'), content: 'never' },
    } : scenario.call;

    const execution = controller.execute(call, { signal: abortController.signal });
    await admissionStarted;
    abortController.abort(new Error(`abort during ${scenario.name}`));
    releaseAdmission();
    const result = await execution;

    assert.equal(result.interrupted, true, scenario.name);
    assert.equal(result.denied, false, scenario.name);
    assert.equal(result.blocked, false, scenario.name);
    assert.equal(result.result.error, `[interrupted: abort during ${scenario.name}]`);
    assert.equal(executions, 0, scenario.name);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ToolExecutionController re-authorizes a permission-scoped command changed by middleware', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-controller-reauth-'));
  const authorized = [];
  let executed = false;
  const controller = new ToolExecutionController({
    cwd: tmp,
    projectRoot: tmp,
    sessionId: 's-reauth',
    middleware: {
      async run(hook, _ctx, _name, input) {
        if (hook === 'tool.before') return { ...input, command: 'second-command' };
        return input;
      },
    },
    permissionService: {
      async authorize(request) {
        authorized.push(request.input.command);
        return authorized.length === 1
          ? { decision: 'allow', source: 'user', permissionContextId: 'first' }
          : { decision: 'deny', source: 'user', reason: 'changed command denied' };
      },
    },
    toolRegistry: {
      async execute() {
        executed = true;
        return { ok: true };
      },
    },
  });

  const result = await controller.execute({
    id: 'tc-reauth',
    name: 'run_shell',
    input: { command: 'first-command' },
  });

  assert.deepEqual(authorized, ['first-command', 'second-command']);
  assert.equal(executed, false);
  assert.equal(result.denied, true);
  assert.match(result.result.error, /changed command denied/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('ToolExecutionController passes a signed portable exact-input grant only after authorization', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-controller-grant-'));
  let captured = null;
  const controller = new ToolExecutionController({
    cwd: tmp,
    projectRoot: tmp,
    sessionId: 's-grant',
    permissionService: {
      authorize: async () => ({ decision: 'allow', source: 'user', permissionContextId: 'approved' }),
    },
    toolRegistry: {
      async execute(name, input, ctx) {
        captured = { name, input, ctx };
        return { ok: true };
      },
    },
  });

  const result = await controller.execute({
    id: 'tc-grant',
    name: 'run_shell',
    input: { command: 'unlisted-command --safe' },
  }, { confineWrites: true });

  assert.equal(result.ok, true);
  assert.equal(captured.ctx.confineWrites, true);
  assert.equal(validateExecutionGrant(captured.ctx.executionGrant, {
    tool: 'run_shell',
    input: captured.input,
    cwd: tmp,
    projectRoot: tmp,
  }), true);
  assert.equal(validateExecutionGrant(captured.ctx.executionGrant, {
    tool: 'run_shell',
    input: { ...captured.input, command: 'different-command' },
    cwd: tmp,
    projectRoot: tmp,
  }), false);
  assert.equal(validateExecutionGrant({ ...captured.ctx.executionGrant }, {
    tool: 'run_shell',
    input: captured.input,
    cwd: tmp,
    projectRoot: tmp,
  }), true, 'a signed grant remains valid after worker serialization');
  assert.equal(validateExecutionGrant({
    ...captured.ctx.executionGrant,
    sig: `${captured.ctx.executionGrant.sig[0] === '0' ? '1' : '0'}${captured.ctx.executionGrant.sig.slice(1)}`,
  }, {
    tool: 'run_shell',
    input: captured.input,
    cwd: tmp,
    projectRoot: tmp,
  }), false, 'a forged serialized grant is rejected');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('out-of-project-root WRITE escalates (Codex deny→ask→allow): approved proceeds, denied blocks, in-root never asks', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-esc-'));
  const outside = path.join(os.tmpdir(), 'tool-esc-out-' + Math.random().toString(36).slice(2), 'note.txt');

  function make(outsideDecision) {
    const executed = [];
    const asked = [];
    const controller = new ToolExecutionController({
      cwd: tmp,
      projectRoot: tmp,
      sessionId: 's1',
      toolRegistry: {
        async execute(name, input) {
          executed.push({ name, input });
          return { written: true, path: input.file_path, approved: input.__approvedOutsideRoot === true };
        },
      },
      permissionService: {
        async authorize(req) {
          asked.push(req.tool);
          if (req.tool === 'write_outside_root') return { decision: outsideDecision, source: 'test' };
          return { decision: 'allow', source: 'test' };
        },
      },
    });
    return { controller, executed, asked };
  }

  // Approved → the write proceeds, carrying the approval flag to the tool.
  {
    const { controller, executed, asked } = make('allow');
    const r = await controller.execute({ name: 'write_file', input: { file_path: outside, content: 'x' } });
    assert.ok(asked.includes('write_outside_root'), 'escalated for approval');
    assert.equal(executed.length, 1, 'tool ran after approval');
    assert.equal(executed[0].input.__approvedOutsideRoot, true, 'approval flag reached the tool');
    assert.ok(!r.blocked, 'not blocked when approved');
    assert.equal(r.result.approved, true);
  }
  // Denied → blocked, the write tool never runs.
  {
    const { controller, executed, asked } = make('deny');
    const r = await controller.execute({ name: 'write_file', input: { file_path: outside, content: 'x' } });
    assert.ok(asked.includes('write_outside_root'), 'escalated for approval');
    assert.equal(executed.length, 0, 'tool did NOT run when denied');
    assert.equal(r.blocked, true);
    assert.match(r.result.error, /outside|approve/i);
  }
  // An IN-root write never escalates.
  {
    const { controller, executed, asked } = make('deny');
    const r = await controller.execute({ name: 'write_file', input: { file_path: path.join(tmp, 'inside.txt'), content: 'x' } });
    assert.ok(!asked.includes('write_outside_root'), 'no escalation for an in-root write');
    assert.equal(executed.length, 1, 'in-root write ran');
    assert.ok(!r.blocked);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('sandbox denial asks once and retries the exact command unsandboxed after approval', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-sandbox-retry-'));
  const executed = [];
  const permissions = [];
  const controller = new ToolExecutionController({
    cwd: tmp,
    projectRoot: tmp,
    sessionId: 'sandbox-retry',
    toolRegistry: {
      async execute(name, input) {
        executed.push({ name, input: { ...input } });
        if (executed.length === 1) {
          return {
            error: "blocked by Memda's write sandbox (seatbelt)",
            sandbox_denial: {
              backend: 'seatbelt',
              blocked_path: '/outside/cache/file',
              writable_roots: [tmp],
              approval_options: [
                { action: 'retry_unsandboxed', label: 'Retry unsandboxed (this once)' },
                { action: 'add_writable_root', label: 'Add target to this session writable roots' },
              ],
            },
          };
        }
        return { stdout: 'ok', sandbox: { contained: false, approval: 'retry_unsandboxed' } };
      },
    },
    permissionService: {
      async authorize(request) {
        permissions.push(request);
        return request.tool === 'sandbox_retry'
          ? { decision: 'allow', source: 'user', sandboxAction: 'retry_unsandboxed' }
          : { decision: 'allow', source: 'test' };
      },
    },
  });

  const result = await controller.execute({
    id: 'sandbox-call',
    name: 'run_shell',
    input: { command: 'tool-that-writes /outside/cache/file' },
  }, { confineWrites: true });

  assert.equal(result.ok, true);
  assert.equal(executed.length, 2);
  assert.equal(executed[1].input.__sandboxMode, 'unsandboxed');
  assert.equal(permissions.some((request) => request.tool === 'sandbox_retry'), true);
  assert.equal(permissions.find((request) => request.tool === 'sandbox_retry').input.blocked_path, '/outside/cache/file');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('model input cannot bypass the sandbox through controller-owned fields', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-sandbox-smuggle-'));
  const executed = [];
  const controller = new ToolExecutionController({
    cwd: tmp,
    projectRoot: tmp,
    sessionId: 'sandbox-smuggle',
    toolRegistry: {
      async execute(name, input) {
        executed.push({ name, input: { ...input } });
        return { stdout: 'contained' };
      },
    },
    permissionService: {
      async authorize() { return { decision: 'allow', source: 'test' }; },
    },
  });

  const result = await controller.execute({
    id: 'sandbox-smuggle-call',
    name: 'run_shell',
    input: {
      command: 'pwd',
      __sandboxMode: 'unsandboxed',
      __sandboxWritableRoots: ['/'],
    },
  }, { confineWrites: true });

  assert.equal(result.ok, true);
  assert.equal(executed.length, 1);
  assert.equal(Object.hasOwn(executed[0].input, '__sandboxMode'), false);
  assert.equal(Object.hasOwn(executed[0].input, '__sandboxWritableRoots'), false);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('non-interactive build ask_user becomes a typed durable wait with immutable provider correlation', async () => {
  const transientCalls = [];
  const controller = new ToolExecutionController({
    cwd: process.cwd(), projectRoot: process.cwd(), sessionId: 'session-question',
    mode: 'build', deferInteractiveWait: true,
    toolRegistry: { execute: async () => { throw new Error('ask_user is host-owned'); } },
    questionManager: {
      park(...args) { transientCalls.push(['park', ...args]); },
      ask(...args) { transientCalls.push(['ask', ...args]); },
    },
  });

  await assert.rejects(controller.execute({
    id: 'tool-call-question-1', name: 'ask_user',
    input: { header: 'Release', question: 'Which release name?', options: ['stable', 'canary'] },
  }, {
    interactive: false, deferInteractiveWait: true,
    providerTurnId: 'provider-turn-question-1', runtimeTurnId: 'runtime-turn-question-1',
  }), (error) => {
    assert.equal(error.code, 'MEMDA_WAITING_INPUT');
    assert.equal(error.attemptWait, true);
    assert.deepEqual(error.waitState, {
      kind: 'input', requestId: error.waitState.requestId,
      detail: {
        interactionKind: 'question', source: 'ask_user',
        providerTurnId: 'provider-turn-question-1', toolCallId: 'tool-call-question-1',
        message: 'Which release name?',
        allowedActions: ['answer', 'cancel'],
        question: { header: 'Release', question: 'Which release name?', options: [], multiple: false, preview: null },
      },
    });
    assert.match(error.waitState.requestId, /^question_[a-f0-9]{32}$/);
    return true;
  });
  assert.deepEqual(transientCalls, [], 'durable broker is the sole wait authority');
});

test('typed source auth-required result parks once and bypasses transient retry', async () => {
  let executions = 0;
  const controller = new ToolExecutionController({
    cwd: process.cwd(), projectRoot: process.cwd(), sessionId: 'session-auth',
    mode: 'build', deferInteractiveWait: true, transientRetryDelayMs: 0,
    continuationResolverRegistry: new ContinuationResolverRegistry({ operations: [{
      operationName: 'source_read', replayable: true, idempotent: true,
      executeOnce: async () => ({ receipt: { idempotencyKey: 'unused', receiptId: 'unused' }, result: { text: 'unused' } }),
    }] }),
    toolRegistry: {
      async execute() {
        executions += 1;
        return {
          error: 'Sign in required', code: 'AUTH_REQUIRED', auth_required: true,
          source: 'atlassian', origin: 'https://example.atlassian.net',
          display_url: 'https://example.atlassian.net/wiki/page',
          completion: { mode: 'manual_retry', retryOperationRef: 'read-rubric' },
        };
      },
    },
  });

  await assert.rejects(controller.execute({
    id: 'tool-call-auth-1', name: 'source_read', input: { ref: 'rubric' },
  }, {
    interactive: false, deferInteractiveWait: true,
    providerTurnId: 'provider-turn-auth-1', runtimeTurnId: 'runtime-turn-auth-1',
  }), (error) => {
    assert.equal(error.code, 'MEMDA_WAITING_INPUT');
    assert.equal(error.waitState.detail.interactionKind, 'external_auth');
    assert.equal(error.waitState.detail.providerTurnId, 'provider-turn-auth-1');
    assert.equal(error.waitState.detail.toolCallId, 'tool-call-auth-1');
    assert.equal(error.waitState.detail.source, 'atlassian');
    assert.equal(error.waitState.detail.origin, 'https://example.atlassian.net');
    assert.match(error.waitState.detail.completion.retryOperationRef, /^continuation_[a-f0-9]{64}$/);
    assert.equal(error.waitState.detail.completion.operationName, 'source_read');
    assert.match(error.waitState.detail.completion.argsDigest, /^[a-f0-9]{64}$/);
    assert.deepEqual(error.waitState.detail.continuation.args, { ref: 'rubric' });
    return true;
  });
  assert.equal(executions, 1, 'auth-required control flow is never transient-retried');
});

test('open_url/open_app require permission and are rejected headless by default', async () => {
  assert.equal(toolRequiresPermission('open_url'), true);
  assert.equal(toolRequiresPermission('open_app'), true);

  // open_url/open_app were once absent from toolRequiresPermission, so
  // ToolExecutionController._execute's permission gate (coding/tool-execution-
  // controller.js ~:349) never called permissionService.authorize() for them at
  // all -- the tool ran unconditionally regardless of headlessPolicy. Prove the
  // gate is now reachable: a permissionService stub that denies is actually
  // consulted (authorize called) and its denial is honored (tool never runs).
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-controller-open-'));
  let executed = 0;
  let authorizeCalls = 0;
  const controller = new ToolExecutionController({
    cwd: tmp,
    projectRoot: tmp,
    sessionId: 's-open',
    provider: 'fake',
    model: 'fake-1',
    headless: true,
    toolRegistry: {
      async execute() {
        executed += 1;
        return { ok: true, opened: true };
      },
    },
    permissionService: {
      async authorize(request) {
        authorizeCalls += 1;
        assert.equal(request.headless, true);
        return { decision: 'deny', source: 'headless', reason: 'Permission required for open_url' };
      },
    },
  });

  const result = await controller.execute({ id: 'tool-call-open-1', name: 'open_url', input: { url: 'https://example.com' } });
  assert.equal(authorizeCalls, 1, 'open_url must now reach the permission service');
  assert.equal(result.ok, false);
  assert.equal(result.denied, true);
  assert.match(result.result.error, /^Permission denied/);
  assert.equal(executed, 0, 'headless-rejected open_url must never reach the underlying tool');

});

test('a REAL, unconfigured PermissionService denies open_url/open_app headless, and the tool never runs', async () => {
  // This is the case that matters. Before the fix, buildToolPermissionRequests
  // (coding/permission-service.js ~:1156) had no entry for open_url/open_app, so it
  // returned [] for them -- and authorize() short-circuits an empty request list to
  // `decision: 'allow', source: 'default'` (permission-service.js ~:233-238) BEFORE
  // headlessPolicy is ever consulted. toolRequiresPermission('open_url') === true was
  // necessary but not sufficient: the gate was vacuous end-to-end. Fixed by
  // listing open_url/open_app alongside applescript/mail_send/etc. in BOTH
  // buildToolPermissionRequests (coding/permission-service.js) and ALWAYS_ASK_TOOLS
  // (tools/permission-checker.js -- the seam applescript already relies on to skip
  // the `projectTrusted && !ALWAYS_ASK_TOOLS.has(tool)` trust auto-allow). No
  // DEFAULT_RULES entries were added -- applescript's headless deny does not depend
  // on any DEFAULT_RULES pattern either, only on ALWAYS_ASK_TOOLS + the per-tool
  // ask-default + headlessPolicy='reject'.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-controller-open-real-'));
  for (const [tool, input] of [['open_url', { url: 'https://example.com' }], ['open_app', { appName: 'Safari' }]]) {
    // Bare authorize() call, no ToolExecutionController involved: a fresh,
    // unconfigured PermissionService (default headlessPolicy='reject', no CTM
    // bridge, no user/project rules) must now deny.
    const bareService = new PermissionService();
    const bareResult = await bareService.authorize({
      sessionId: 's-real', tool, input, cwd: tmp, projectRoot: tmp, headless: true, metadata: {},
    });
    assert.equal(bareResult.decision, 'deny', `${tool}: a real, unconfigured, headless PermissionService must deny by default`);
    assert.equal(bareResult.source, 'headless');

    // End-to-end through ToolExecutionController with that SAME real service:
    // the underlying tool must never execute.
    let toolExecuted = 0;
    const realController = new ToolExecutionController({
      cwd: tmp,
      projectRoot: tmp,
      sessionId: 's-real',
      provider: 'fake',
      model: 'fake-1',
      headless: true,
      toolRegistry: {
        async execute() {
          toolExecuted += 1;
          return { ok: true, opened: true };
        },
      },
      permissionService: new PermissionService(),
    });
    const realResult = await realController.execute({ id: `tool-call-real-${tool}`, name: tool, input });
    assert.equal(realResult.ok, false, `${tool}: execute() must report ok:false`);
    assert.equal(realResult.denied, true, `${tool}: execute() must report denied:true`);
    assert.match(realResult.result.error, /^Permission denied/);
    assert.equal(toolExecuted, 0, `${tool}: the underlying tool must never run under a real, headless, unconfigured PermissionService`);
  }
});
