'use strict';
// The side-effect class of every tool the coding registry
// knows, and the class-driven permission gate that must reach a permission check
// exactly once per call on both the coding-agent surface and the chat surface.
//
// No network, no CTM, no dev instance: every permission service is a stub.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ToolRegistry, inferSideEffect } = require('../coding/tool-registry');
const { inferSideEffect: runtimeInferSideEffect } = require('../runtime/tool-executor');
const {
  ToolExecutionController,
  toolRequiresPermission,
} = require('../coding/tool-execution-controller');
const { StreamProcessor } = require('../coding/stream-processor');
const { LOCAL_TOOL_DEFINITIONS } = require('../tools/local-tools');
const { CODING_TOOLS } = require('../coding-orchestrator');
const { ASSISTANT_SAFE_ALLOW_TOOLS } = require('../coding/permission-service');

// The three egress tools and the six write tools that were ungated before.
const EGRESS_TOOLS = ['web_fetch', 'web_search', 'check_url'];
const NEWLY_CHECKED_WRITE_TOOLS = [
  'move_file', 'remember_fact', 'calendar_create', 'create_job', 'notification', 'reminder_create',
];
const KNOWN_CLASSES = new Set(['read', 'write', 'network', 'process', 'external']);

function definitionsFor(names, source) {
  return names.map((name) => {
    const tool = source.find((candidate) => candidate.name === name);
    assert.ok(tool, `${name} must exist in the tool list it was derived from`);
    return {
      name,
      description: tool.description || `${name} tool`,
      input_schema: tool.input_schema || tool.inputSchema || { type: 'object', properties: {} },
    };
  });
}

// Derived from the registry itself (never hand-copied) so the table cannot drift.
async function registrySpecs() {
  const seen = new Set();
  const builtinTools = [...new Map(
    [...LOCAL_TOOL_DEFINITIONS, ...CODING_TOOLS].map((tool) => [tool.name, tool]),
  ).values()].map((tool) => {
    seen.add(tool.name);
    return {
      name: tool.name,
      description: tool.description || `${tool.name} tool`,
      input_schema: tool.input_schema || tool.inputSchema || { type: 'object', properties: {} },
    };
  });
  assert.ok(builtinTools.length > 30, 'the registry table must be derived from the real tool lists');
  // The chat lane mounts four of the six write tools from the chat-turn builtin list
  // (chat/phases/prepare-run.js) plus a class-only name (move_file), none of which
  // appear in the two static lists above — add them by name so the table covers the
  // tools this change is about, not just the ones those lists happen to carry.
  for (const name of [...EGRESS_TOOLS, ...NEWLY_CHECKED_WRITE_TOOLS, 'move_file', 'start_coding']) {
    if (seen.has(name)) continue;
    seen.add(name);
    builtinTools.push({ name, description: `${name} tool`, input_schema: { type: 'object', properties: {} } });
  }
  const registry = new ToolRegistry({ builtinTools });
  const specs = await registry.getToolSpecs({});
  return specs.filter((spec) => seen.has(spec.name));
}

function makeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sec-classes-home-'));
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

test('class table: every tool the coding registry knows declares a class, and the three egress tools are `network`', async () => {
  const specs = await registrySpecs();
  const table = specs.map((spec) => [spec.name, spec.sideEffect]);

  for (const [name, sideEffect] of table) {
    assert.ok(KNOWN_CLASSES.has(sideEffect), `${name} has an unknown class: ${sideEffect}`);
  }

  const byName = new Map(table);
  for (const name of EGRESS_TOOLS) {
    assert.equal(byName.get(name), 'network', `${name} must be a network tool`);
    // Both classifiers must agree (coding/tool-registry.js and runtime/tool-executor.js).
    assert.equal(inferSideEffect(name), 'network', `coding classifier disagrees for ${name}`);
    assert.equal(runtimeInferSideEffect(name), 'network', `runtime classifier disagrees for ${name}`);
  }

  for (const name of [...NEWLY_CHECKED_WRITE_TOOLS, 'move_file', 'start_coding']) {
    assert.equal(byName.get(name), 'write', `${name} must stay a write tool`);
  }

  // A read tool stays read — the class change is scoped to the three.
  assert.equal(byName.get('read_file'), 'read');
  assert.equal(inferSideEffect('think'), 'read');
  assert.equal(inferSideEffect('list_directory'), 'read');
});

test('gate: every network/write tool requires permission, and the three egress tools do', async () => {
  const specs = await registrySpecs();
  const gated = specs.filter((spec) => spec.sideEffect === 'network' || spec.sideEffect === 'write');
  assert.ok(gated.length > 10, 'the class-driven gate must cover more than a handful of tools');
  for (const spec of gated) {
    assert.equal(toolRequiresPermission(spec.name), true, `${spec.name} (${spec.sideEffect}) must be gated`);
  }
  for (const name of EGRESS_TOOLS) {
    assert.equal(toolRequiresPermission(name), true, `${name} must reach the permission check`);
  }
});

test('gate: a read tool is still ungated, and the legacy name list is unchanged', () => {
  assert.equal(toolRequiresPermission('think'), false);
  assert.equal(toolRequiresPermission('list_directory'), false);
  assert.equal(toolRequiresPermission('bg_output'), false);
  // Names gated before the class change stay gated even though they are not
  // network/write class (the list is OR'd, never replaced).
  for (const name of ['run_shell', 'read_file', 'load_skill', 'mcp_call']) {
    assert.equal(toolRequiresPermission(name), true, `${name} must still be gated`);
  }
  assert.equal(toolRequiresPermission('mcp__some_server__tool'), true);
  assert.equal(toolRequiresPermission('skill__some_skill'), true);
});

const EXECUTION_INPUTS = {
  write_file: { file_path: 'out.txt', content: 'x' },
  edit_file: { file_path: 'out.txt', old_string: 'x', new_string: 'y' },
  multi_edit: { file_path: 'out.txt', edits: [{ old_string: 'x', new_string: 'y' }] },
  delete_file: { file_path: 'out.txt' },
  apply_patch: { patch_text: '*** Begin Patch\n*** Add File: out.txt\n+x\n*** End Patch\n' },
  move_file: { from: 'a.txt', to: 'b.txt' },
  run_shell: { command: 'echo hi' },
  open_url: { url: 'https://example.com' },
  open_app: { appName: 'Finder' },
  mail_send: { to: 'nobody@example.com', subject: 's', body: 'b' },
  mail_reply: { id: 'm1', body: 'b' },
  slack_send_message: { channel: 'c', text: 't' },
  web_fetch: { url: 'https://example.com' },
  web_search: { query: 'example' },
  check_url: { url: 'https://example.com' },
  applescript: { script: 'return 1' },
};

// Pre-existing, NOT introduced by this change: these two rebuild their permission
// request once more because `_decorateInput` adds sessionId/projectRoot for
// PROJECT_ROOT_TOOLS (coding/tool-execution-controller.js:888-891), so the
// execution fingerprint compared at :453-455 no longer matches and the controller
// re-requests. Both were already gated before this change (the literal list at
// :1107-1117), so the double call is not a class-gate artefact.
const PRE_EXISTING_REBIND_TOOLS = new Set(['apply_patch', 'delete_file']);

test('coding surface: each network/write tool reaches a stubbed authorize once per call', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sec-classes-cwd-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const specs = await registrySpecs();
  const gated = specs.filter((spec) => spec.sideEffect === 'network' || spec.sideEffect === 'write');
  const failures = [];

  for (const spec of gated) {
    const name = spec.name;
    let authorizeCalls = 0;
    let executed = 0;
    const controller = new ToolExecutionController({
      cwd,
      projectRoot: cwd,
      sessionId: 's-classes',
      provider: 'fake',
      model: 'fake-1',
      headless: true,
      toolRegistry: {
        async execute() {
          executed += 1;
          return { ok: true, ran: name };
        },
      },
      permissionService: {
        async authorize() {
          authorizeCalls += 1;
          return { decision: 'allow', source: 'test-stub' };
        },
      },
    });
    const result = await controller.execute({
      id: `call-${name}`,
      name,
      input: { ...(EXECUTION_INPUTS[name] || {}) },
    });
    const expectedCalls = PRE_EXISTING_REBIND_TOOLS.has(name) ? 2 : 1;
    if (authorizeCalls !== expectedCalls || executed !== 1 || result.ok !== true) {
      failures.push(`${name}: authorizeCalls=${authorizeCalls} (expected ${expectedCalls}) executed=${executed} ok=${result.ok} error=${result?.result?.error || ''}`);
    }
  }

  assert.deepEqual(failures, [], 'every network/write tool must reach authorize and then run');
});

test('coding surface: a stubbed deny never executes the tool', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sec-classes-deny-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  for (const name of [...EGRESS_TOOLS, ...NEWLY_CHECKED_WRITE_TOOLS]) {
    let authorizeCalls = 0;
    let executed = 0;
    const controller = new ToolExecutionController({
      cwd,
      projectRoot: cwd,
      sessionId: 's-deny',
      provider: 'fake',
      model: 'fake-1',
      headless: true,
      toolRegistry: {
        async execute() {
          executed += 1;
          return { ok: true };
        },
      },
      permissionService: {
        async authorize() {
          authorizeCalls += 1;
          return { decision: 'deny', source: 'test-stub', reason: 'denied by test' };
        },
      },
    });
    const result = await controller.execute({
      id: `deny-${name}`,
      name,
      input: { ...(EXECUTION_INPUTS[name] || {}) },
    });
    assert.equal(authorizeCalls, 1, `${name}: authorize must be called exactly once`);
    assert.equal(result.ok, false, `${name}: a denied call must not report ok`);
    assert.equal(result.denied, true, `${name}: a denied call must be marked denied`);
    assert.equal(executed, 0, `${name}: a denied tool must never execute`);
  }
});

test('chat surface: StreamProcessor reaches the stubbed authorize exactly once per call', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sec-classes-chat-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  for (const name of [...EGRESS_TOOLS, ...NEWLY_CHECKED_WRITE_TOOLS]) {
    let authorizeCalls = 0;
    const processor = new StreamProcessor({
      provider: { type: 'fake' },
      model: 'fake-1',
      headless: true,
      toolExecutorHandlesPermissions: false,
      permissionService: {
        async authorize() {
          authorizeCalls += 1;
          return { decision: 'allow', source: 'test-stub' };
        },
      },
    });
    const call = { id: `chat-${name}`, name, input: { ...(EXECUTION_INPUTS[name] || {}) } };
    const decision = await processor._authorizeDirectTool(call, { provider: 'fake', model: 'fake-1', turnId: 't-1' }, { sessionId: 's-chat', cwd });
    assert.equal(authorizeCalls, 1, `${name}: the chat surface must check permissions exactly once per call`);
    assert.equal(decision.allowed, true, `${name}: a stubbed allow must be honoured on the chat surface`);
  }

  // A read tool is still not checked on the chat surface (unchanged behaviour).
  let readAuthorizeCalls = 0;
  const readProcessor = new StreamProcessor({
    provider: { type: 'fake' },
    model: 'fake-1',
    headless: true,
    toolExecutorHandlesPermissions: false,
    permissionService: { async authorize() { readAuthorizeCalls += 1; return { decision: 'allow' }; } },
  });
  const readDecision = await readProcessor._authorizeDirectTool(
    { id: 'chat-think', name: 'think', input: {} },
    { provider: 'fake', model: 'fake-1', turnId: 't-2' },
    { sessionId: 's-chat', cwd },
  );
  assert.equal(readDecision, null, 'an ungated read tool still returns null (no permission call)');
  assert.equal(readAuthorizeCalls, 0);
});

test('chat surface: a stubbed deny is surfaced as denied', async () => {
  const processor = new StreamProcessor({
    provider: { type: 'fake' },
    model: 'fake-1',
    headless: true,
    toolExecutorHandlesPermissions: false,
    permissionService: {
      async authorize() {
        return { decision: 'deny', reason: 'denied by test' };
      },
    },
  });
  const decision = await processor._authorizeDirectTool(
    { id: 'chat-web-fetch', name: 'web_fetch', input: { url: 'https://example.com' } },
    { provider: 'fake', model: 'fake-1', turnId: 't-3' },
    { sessionId: 's-chat', cwd: process.cwd() },
  );
  assert.equal(decision.denied, true);
  assert.equal(decision.allowed, undefined);
});

test('check_url is no longer in ASSISTANT_SAFE_ALLOW_TOOLS', () => {
  assert.equal(ASSISTANT_SAFE_ALLOW_TOOLS.has('check_url'), false, 'check_url is egress, not an assistant-safe read');
  assert.equal(ASSISTANT_SAFE_ALLOW_TOOLS.has('web_fetch'), false);
  assert.equal(ASSISTANT_SAFE_ALLOW_TOOLS.has('web_search'), false);
  // A genuine read tool stays in the set.
  assert.equal(ASSISTANT_SAFE_ALLOW_TOOLS.has('read_file'), true);
});
