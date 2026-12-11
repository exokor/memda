'use strict';
// What a user actually sees for the three network tools
// (web_fetch, web_search, check_url) and the six newly-checked write tools
// (move_file, remember_fact, calendar_create, create_job, notification,
// reminder_create) on each surface, with a temp HOME and no rule files.
//
// No real network: the CTM bridge is stubbed by replacing global.fetch. No CTM, no
// dev instance, no primary port.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const checker = require('../tools/permission-checker');
const {
  PermissionService,
  WAIT_FOR_REPLY,
  clearPendingPermissions,
} = require('../coding/permission-service');
const { ToolExecutionController } = require('../coding/tool-execution-controller');
const { ToolRegistry } = require('../coding/tool-registry');

const EGRESS_TOOLS = ['web_fetch', 'web_search', 'check_url'];
const WRITE_TOOLS = ['move_file', 'remember_fact', 'calendar_create', 'create_job', 'notification', 'reminder_create'];

function makeIsolatedWorld(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-netperm-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-netperm-cwd-'));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    // A parked interactive prompt is a shared, module-level map — never leak one.
    clearPendingPermissions();
    checker.configure({});
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  // A fresh HOME must not inherit a previously cached rule layer.
  checker.configure({});
  return { home, cwd };
}

function writeUserRule(home, rule) {
  const dir = path.join(home, '.memda');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'permissions.json'), JSON.stringify(rule), 'utf8');
}

function installCtmStub(t, { decision = 'allow', unavailable = false } = {}) {
  const calls = [];
  const previous = global.fetch;
  global.fetch = async (url, init = {}) => {
    calls.push(String(url));
    if (unavailable) throw new Error('ctm unreachable (test stub)');
    if (String(url).includes('/api/permissions/memda-register')) {
      return { ok: true, json: async () => ({ rowId: 1 }) };
    }
    if (String(url).includes('/api/permissions/memda-record')) {
      return { ok: true, json: async () => ({ ok: true }) };
    }
    return {
      ok: true,
      json: async () => ({ decision, class: decision === 'allow' ? 'allow' : 'unlisted_ask', source: 'ctm-test', actionHash: JSON.parse(init.body || '{}').envelope?.actionHash }),
    };
  };
  t.after(() => {
    global.fetch = previous;
  });
  return calls;
}

function makeController({ cwd, permissionService, executed }) {
  return new ToolExecutionController({
    cwd,
    projectRoot: cwd,
    sessionId: 's-netperm',
    provider: 'fake',
    model: 'fake-1',
    headless: true,
    toolRegistry: {
      async execute(name, input) {
        executed.push(name);
        return { ok: true, tool: name, input };
      },
    },
    permissionService,
  });
}

async function authorizeVia(service, { tool, cwd, headless, deferInteractiveWait = false, timeoutMs }) {
  return service.authorize({
    sessionId: 's-netperm',
    tool,
    input: tool === 'web_fetch' || tool === 'check_url' ? { url: 'https://example.com' } : { query: 'example' },
    cwd,
    projectRoot: cwd,
    headless,
    deferInteractiveWait,
    timeoutMs,
    metadata: {},
  });
}

test('fresh install — the three network tools run with no prompt and no failure (interactive, unattended)', async (t) => {
  const { home, cwd } = makeIsolatedWorld(t);
  assert.equal(fs.existsSync(path.join(home, '.memda', 'permissions.json')), false, 'no rule files in the temp HOME');
  assert.equal(fs.existsSync(path.join(cwd, '.memda', 'permissions.json')), false, 'no project rule files');

  for (const interactive of [true, false]) {
    const service = new PermissionService(interactive ? { timeoutMs: WAIT_FOR_REPLY } : { timeoutMs: 0, headlessPolicy: 'reject' });
    for (const tool of EGRESS_TOOLS) {
      const asked = [];
      const decision = await service.authorize({
        sessionId: 's-netperm',
        tool,
        input: { url: 'https://example.com', query: 'example' },
        cwd,
        projectRoot: cwd,
        headless: !interactive,
        onPermissionAsked: (entry) => asked.push(entry),
        metadata: {},
      });
      assert.equal(decision.decision, 'allow', `${tool} (${interactive ? 'interactive' : 'unattended'}) must be allowed on a fresh install, got ${decision.decision} (${decision.reason})`);
      assert.deepEqual(asked, [], `${tool} (${interactive ? 'interactive' : 'unattended'}) must not park a prompt`);
    }
  }

  // End to end through the controller: the tool actually runs in both modes.
  for (const interactive of [true, false]) {
    const executed = [];
    const service = new PermissionService(interactive ? { timeoutMs: WAIT_FOR_REPLY } : { timeoutMs: 0, headlessPolicy: 'reject' });
    const controller = makeController({ cwd, permissionService: service, executed });
    // The controller reads headless from its own construction; build one per mode.
    controller.headless = !interactive;
    const result = await controller.execute({ id: `c1-${interactive}`, name: 'web_fetch', input: { url: 'https://example.com' } });
    assert.equal(result.ok, true, `web_fetch (${interactive ? 'interactive' : 'unattended'}) must run on a fresh install`);
    assert.deepEqual(executed, ['web_fetch']);
  }
});

test('fresh install — the six write tools run with no prompt and no failure (interactive, unattended)', async (t) => {
  const { cwd } = makeIsolatedWorld(t);
  for (const interactive of [true, false]) {
    const executed = [];
    const service = new PermissionService(interactive ? { timeoutMs: WAIT_FOR_REPLY } : { timeoutMs: 0, headlessPolicy: 'reject' });
    const controller = makeController({ cwd, permissionService: service, executed });
    controller.headless = !interactive;
    for (const tool of WRITE_TOOLS) {
      const asked = [];
      const decision = await service.authorize({
        sessionId: 's-netperm',
        tool,
        input: { path: 'a.txt' },
        cwd,
        projectRoot: cwd,
        headless: !interactive,
        onPermissionAsked: (entry) => asked.push(entry),
        metadata: {},
      });
      assert.equal(decision.decision, 'allow', `${tool} (${interactive ? 'interactive' : 'unattended'}) must be allowed on a fresh install, got ${decision.decision} (${decision.reason})`);
      assert.deepEqual(asked, [], `${tool} must not park a prompt`);

      const result = await controller.execute({ id: `c3-${tool}-${interactive}`, name: tool, input: { path: 'a.txt' } });
      assert.equal(result.ok, true, `${tool} (${interactive ? 'interactive' : 'unattended'}) must still run`);
    }
    assert.deepEqual(executed, WRITE_TOOLS);
  }
});

test('an owner CTM DENY for a network tool means the tool never runs', async (t) => {
  const { cwd } = makeIsolatedWorld(t);
  checker.configure({ ctmUrl: 'http://ctm.test.invalid:0' });
  const calls = installCtmStub(t, { decision: 'deny' });

  for (const tool of EGRESS_TOOLS) {
    const executed = [];
    const service = new PermissionService({ timeoutMs: 0, headlessPolicy: 'reject' });
    const controller = makeController({ cwd, permissionService: service, executed });
    const result = await controller.execute({ id: `deny-${tool}`, name: tool, input: { url: 'https://example.com' } });
    assert.equal(result.ok, false, `${tool}: CTM deny must block the call`);
    assert.equal(result.denied, true, `${tool}: CTM deny must be surfaced as denied`);
    assert.deepEqual(executed, [], `${tool}: CTM deny must never execute the tool`);
  }
  assert.ok(calls.some((url) => url.includes('/api/permissions/check')), 'the CTM bridge must have been consulted');
});

test('an owner CTM ASK parks a prompt interactively and denies unattended', async (t) => {
  const { cwd } = makeIsolatedWorld(t);
  checker.configure({ ctmUrl: 'http://ctm.test.invalid:0' });

  // Interactive: the request parks (decision 'wait'), it is never auto-denied.
  installCtmStub(t, { decision: 'ask' });
  const interactive = new PermissionService({ timeoutMs: WAIT_FOR_REPLY });
  const parked = await authorizeVia(interactive, { tool: 'web_fetch', cwd, headless: false, deferInteractiveWait: true });
  assert.equal(parked.decision, 'wait', `interactive CTM ask must park a prompt, got ${parked.decision} (${parked.reason})`);
  assert.equal(parked.waitState?.kind, 'approval');

  // Unattended: nobody to ask, so the ask resolves to deny.
  const unattended = new PermissionService({ timeoutMs: 0, headlessPolicy: 'reject' });
  const denied = await authorizeVia(unattended, { tool: 'web_fetch', cwd, headless: true });
  assert.equal(denied.decision, 'deny', `unattended CTM ask must deny, got ${denied.decision}`);
});

test('unattended + CTM unreachable keeps the local verdict (tool runs), and never upgrades a local deny/ask', async (t) => {
  const { home, cwd } = makeIsolatedWorld(t);
  checker.configure({ ctmUrl: 'http://ctm.test.invalid:0' });
  installCtmStub(t, { unavailable: true });

  // Fresh install: the local evaluator allows, so the tool must still run.
  const executed = [];
  const service = new PermissionService({ timeoutMs: 0, headlessPolicy: 'reject' });
  const controller = makeController({ cwd, permissionService: service, executed });
  for (const tool of [...EGRESS_TOOLS, ...WRITE_TOOLS]) {
    const result = await controller.execute({ id: `c2-${tool}`, name: tool, input: { url: 'https://example.com' } });
    assert.equal(result.ok, true, `${tool}: a CTM outage on an unattended surface must keep the local allow (got ${result?.result?.error || result?.result?.reason})`);
  }
  assert.deepEqual(executed, [...EGRESS_TOOLS, ...WRITE_TOOLS]);

  // A local ASK rule for a tool that is NOT in ALWAYS_ASK_TOOLS is collapsed to the
  // evaluator's `allow`/`default` fall-through before the bridge is ever consulted
  // (tools/permission-checker.js:454-459) — pre-existing, unchanged here, and exactly
  // why these tools must not be added to ALWAYS_ASK_TOOLS (that would park a card
  // on every fetch). Nothing here upgrades: the local verdict really was `allow`.
  writeUserRule(home, { web_fetch: 'ask' });
  checker.configure({ ctmUrl: 'http://ctm.test.invalid:0' });
  const askService = new PermissionService({ timeoutMs: 0, headlessPolicy: 'reject' });
  const askResult = await authorizeVia(askService, { tool: 'web_fetch', cwd, headless: true });
  assert.equal(askResult.decision, 'allow', `a non-ALWAYS_ASK ask rule is a local allow (got ${askResult.decision})`);

  // Local DENY rule for the tool: the fallback must never upgrade it to allow.
  writeUserRule(home, { web_fetch: 'deny' });
  checker.configure({ ctmUrl: 'http://ctm.test.invalid:0' });
  const denyService = new PermissionService({ timeoutMs: 0, headlessPolicy: 'reject' });
  const denied = await authorizeVia(denyService, { tool: 'web_fetch', cwd, headless: true });
  assert.equal(denied.decision, 'deny', `a local deny must stay a deny, got ${denied.decision}`);
});

test('the three network tools keep parallel batching while each call is still checked', async () => {
  const { inferSideEffect } = require('../coding/tool-registry');
  const { isRuntimeToolParallelSafe, normalizeRuntimeToolSpec, RuntimeToolExecutor } = require('../runtime/tool-executor');
  const registry = new ToolRegistry({
    builtinTools: [...EGRESS_TOOLS, 'mail_attachments', 'remember_fact'].map((name) => ({ name, description: `${name} tool`, input_schema: { type: 'object', properties: {} } })),
  });
  const specs = await registry.getToolSpecs({});
  for (const spec of specs) {
    if (!EGRESS_TOOLS.includes(spec.name)) {
      // Other network/write tools did not batch before and still do not.
      assert.equal(isRuntimeToolParallelSafe(spec), false, `${spec.name} must not batch`);
      continue;
    }
    assert.equal(inferSideEffect(spec.name), 'network');
    assert.equal(spec.readOnly, false, `${spec.name} is no longer a read-only tool`);
    assert.equal(spec.approval, 'required');
    assert.equal(normalizeRuntimeToolSpec(spec).sideEffect, 'network');
    assert.equal(isRuntimeToolParallelSafe(spec), true, `${spec.name} keeps today's parallel batching`);
  }

  // Three web_fetch calls in one step run concurrently, and each one is dispatched
  // (where the stream processor runs the per-call permission check) exactly once.
  let inFlight = 0;
  let peak = 0;
  const dispatched = [];
  const executor = new RuntimeToolExecutor({
    toolSpecs: specs,
    executeToolCall: async (call) => {
      dispatched.push(call.id);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      return { ok: true, content: 'ok' };
    },
  });
  await executor.run([1, 2, 3].map((n) => ({ id: `f${n}`, name: 'web_fetch', input: { url: 'https://example.com' } })), {});
  assert.deepEqual(dispatched.sort(), ['f1', 'f2', 'f3']);
  assert.equal(peak, 3, 'the three fetches batch together');
});

test('every tool that starts being checked (registry class network/write) is a fresh-install allow with no prompt', async (t) => {
  const { cwd } = makeIsolatedWorld(t);
  const { inferSideEffect } = require('../coding/tool-registry');
  const { LOCAL_TOOL_DEFINITIONS } = require('../tools/local-tools');
  const { CODING_TOOLS } = require('../coding-orchestrator');
  const { ALWAYS_ASK_TOOLS } = checker;
  const names = [...new Set([...LOCAL_TOOL_DEFINITIONS, ...CODING_TOOLS].map((tool) => tool.name)
    .concat(EGRESS_TOOLS, WRITE_TOOLS))]
    .filter((name) => ['network', 'write'].includes(inferSideEffect(name)))
    // ALWAYS_ASK tools already had their own per-tool branch and keep it unchanged.
    .filter((name) => !ALWAYS_ASK_TOOLS.has(name))
    .sort();
  assert.ok(names.length >= EGRESS_TOOLS.length + WRITE_TOOLS.length);
  t.diagnostic(`checked-by-class, non-ALWAYS_ASK: ${names.join(', ')}`);
  for (const interactive of [true, false]) {
    const service = new PermissionService(interactive ? { timeoutMs: WAIT_FOR_REPLY } : { timeoutMs: 0, headlessPolicy: 'reject' });
    for (const tool of names) {
      if (['write_file', 'edit_file', 'multi_edit', 'apply_patch', 'delete_file'].includes(tool)) continue; // path-scoped file tools: own branch, unchanged
      const asked = [];
      const decision = await service.authorize({
        sessionId: 's-netperm', tool, input: { url: 'https://example.com', query: 'example', path: 'a.txt' },
        cwd, projectRoot: cwd, headless: !interactive, onPermissionAsked: (entry) => asked.push(entry), metadata: {},
      });
      assert.equal(decision.decision, 'allow', `${tool} (${interactive ? 'interactive' : 'unattended'}) got ${decision.decision} (${decision.reason})`);
      assert.deepEqual(asked, [], `${tool} must not park a prompt`);
    }
  }
});

test('the per-tool request branches keep precedence over the class branch', async (t) => {
  const { cwd } = makeIsolatedWorld(t);
  const { buildToolPermissionRequests } = require('../coding/permission-service');
  for (const tool of ['mail_send', 'mail_reply', 'slack_send_message', 'open_url', 'open_app', 'applescript']) {
    const requests = await buildToolPermissionRequests(tool, {}, { cwd, projectRoot: cwd, sessionId: 's-netperm' });
    assert.equal(requests.length, 1, `${tool} builds one request`);
    assert.notEqual(requests[0].classGate, true, `${tool} keeps its own branch (no class-gate outage fallback)`);
  }
  for (const tool of [...EGRESS_TOOLS, ...WRITE_TOOLS]) {
    const requests = await buildToolPermissionRequests(tool, {}, { cwd, projectRoot: cwd, sessionId: 's-netperm' });
    assert.equal(requests.length, 1, `${tool} builds one request`);
    assert.equal(requests[0].classGate, true, `${tool} is checked through the class branch`);
  }
});
