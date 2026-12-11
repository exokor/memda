'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { useTempMemdaSessionsDir } = require('../tests/helpers/temp-memda-sessions');

const { AgentCatalog } = require('../coding/agent-catalog');
const { LifecycleHookBus } = require('../coding/lifecycle-hooks');
const { RuntimeEventWriter } = require('../coding/runtime-events');
const { TaskTool } = require('../coding/task-tool');
const { ToolRegistry } = require('../coding/tool-registry');
const orchestrator = require('../coding-orchestrator');

useTempMemdaSessionsDir();

test('AgentCatalog lists visible built-ins and filters read-only tools', () => {
  const catalog = new AgentCatalog({ overrides: {} });
  const visibleIds = catalog.list().map((agent) => agent.id);

  assert.ok(visibleIds.includes('build'));
  assert.ok(visibleIds.includes('plan'));
  assert.ok(visibleIds.includes('master'));
  assert.ok(visibleIds.includes('mixed'));
  assert.equal(visibleIds.includes('summary'), false);

  const tools = [
    { name: 'read_file' },
    { name: 'grep_files' },
    { name: 'edit_file' },
    { name: 'run_shell' },
  ];
  assert.deepEqual(catalog.toolsForAgent(tools, 'plan').map((tool) => tool.name), ['read_file', 'grep_files']);
  assert.deepEqual(catalog.toolsForAgent(tools, 'build').map((tool) => tool.name), ['read_file', 'grep_files', 'edit_file', 'run_shell']);
  assert.deepEqual(catalog.toolsForAgent([...tools, { name: 'task' }], 'master').map((tool) => tool.name), ['read_file', 'grep_files', 'run_shell', 'task']);
});

test('AgentCatalog derives child-safe toolsets without recursive task/todo tools', () => {
  const catalog = new AgentCatalog({ overrides: {} });
  const tools = [
    { name: 'read_file' },
    { name: 'edit_file' },
    { name: 'run_shell' },
    { name: 'update_todos' },
    { name: 'task' },
  ];

  assert.deepEqual(
    catalog.toolsForAgent(tools, 'build', { isChild: true }).map((tool) => tool.name),
    ['read_file', 'edit_file', 'run_shell'],
  );
  assert.deepEqual(
    catalog.toolsForAgent(tools, 'master', { isChild: true }).map((tool) => tool.name),
    ['read_file', 'run_shell'],
  );
});

test('AgentCatalog loads project overrides from .memda/agents.json', () => {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-agent-catalog-'));
  try {
    fs.mkdirSync(path.join(projectRoot, '.memda'));
    fs.writeFileSync(path.join(projectRoot, '.memda', 'agents.json'), JSON.stringify({
      specialist: {
        mode: 'review',
        description: 'Review a narrow subsystem.',
        tools: ['read_file'],
        model: 'deepseek-v4-pro',
      },
      build: {
        description: 'Project-specific builder.',
      },
    }));

    const catalog = new AgentCatalog({ projectRoot });
    assert.equal(catalog.get('specialist').mode, 'review');
    assert.equal(catalog.get('specialist').model, 'deepseek-v4-pro');
    assert.equal(catalog.get('build').description, 'Project-specific builder.');
  } finally {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('TaskTool creates child task, invokes runner, and emits transcript parts', async () => {
  const records = [];
  const runs = [];
  const tool = new TaskTool({
    agentCatalog: new AgentCatalog({ overrides: {} }),
    transcript: { appendPart: async (record) => records.push(record) },
    runner: async ({ prompt, agent, taskId, ctx }) => {
      runs.push({ prompt, agent, taskId, ctx });
      return { success: true, output: `ran ${agent.id}` };
    },
  });

  const result = await tool.execute({ prompt: 'Inspect parser behavior', agent: 'plan' }, {
    sessionId: 'parent-session',
    cwd: '/repo',
  });

  assert.equal(result.agent, 'plan');
  assert.equal(result.result.output, 'ran plan');
  assert.equal(runs.length, 1);
  const { PARENT_REPORT_CONTRACT: CONTRACT } = require('../coding/task-tool');
  assert.equal(runs[0].prompt, `Inspect parser behavior${CONTRACT}`);
  assert.equal(runs[0].agent.mode, 'plan');
  // There is no task ledger to read back (migration 97
  // dropped `tasks`), so the subtask is proven by the transcript parts below.
  assert.match(result.task_id, /^task_[0-9a-f]{8}$/);
  assert.deepEqual(records.map((record) => record.partType), ['subtask', 'subtask']);
  assert.deepEqual(records.map((record) => record.data.state), ['created', 'completed']);
});

test('TaskTool refuses a run with no prompt', async () => {
  // A run needs a prompt; with none, packet validation rejects it before the
  // runner is reached.
  let ran = false;
  const tool = new TaskTool({
    agentCatalog: new AgentCatalog({ overrides: {} }),
    runner: async () => {
      ran = true;
      return { success: true };
    },
  });

  const result = await tool.execute({}, { sessionId: 'parent-session', cwd: '/repo' });

  assert.equal(result.invalid, true);
  assert.match(result.error, /objective is required/);
  assert.equal(ran, false);
});

test('TaskTool exposes only synchronous run inputs in its schema', () => {
  const tool = new TaskTool({ agentCatalog: new AgentCatalog({ overrides: {} }) });
  const properties = tool.definition().input_schema.properties;

  for (const removed of ['action', 'task_id', 'defer', 'async', 'resume']) {
    assert.equal(Object.hasOwn(properties, removed), false, `${removed} must not be an input`);
  }
  assert.ok(properties.prompt);
  assert.match(tool.definition().description, /synchronously/);
});

test('TaskTool rejects removed lifecycle shapes without running or emitting events', async () => {
  const shapes = [
    { action: 'cancel', task_id: 'x' },
    { action: 'status', task_id: 'x' },
    { action: 'create', prompt: 'p' },
    { action: 'teleport', prompt: 'p' },
    { defer: true, prompt: 'p' },
    { async: true, prompt: 'p' },
    { resume: true, task_id: 'x' },
    { task_id: 'x', prompt: 'p' },
  ];

  for (const args of shapes) {
    const records = [];
    const events = [];
    let ran = false;
    const tool = new TaskTool({
      agentCatalog: new AgentCatalog({ overrides: {} }),
      transcript: { appendPart: async (record) => records.push(record) },
      lifecycleHooks: { emit: async (type, payload) => events.push({ type, payload }) },
      runner: async () => {
        ran = true;
        return { success: true };
      },
    });

    const result = await tool.execute(args, { sessionId: 'parent-session', cwd: '/repo' });

    assert.equal(result.invalid, true, `${JSON.stringify(args)} must be refused`);
    assert.match(result.error, /only synchronous runs are supported/);
    assert.equal(result.task_id, undefined);
    assert.equal(ran, false, `${JSON.stringify(args)} must not invoke the runner`);
    assert.deepEqual(records, [], `${JSON.stringify(args)} must not append transcript parts`);
    assert.deepEqual(events, [], `${JSON.stringify(args)} must not emit lifecycle events`);
  }
});

test('TaskTool accepts an explicit run action', async () => {
  const tool = new TaskTool({
    agentCatalog: new AgentCatalog({ overrides: {} }),
    runner: async () => ({ success: true, output: 'ran' }),
  });

  const result = await tool.execute({ action: 'run', prompt: 'Inspect parser behavior', agent: 'plan' }, {
    sessionId: 'parent-session',
    cwd: '/repo',
  });

  assert.equal(result.invalid, undefined);
  assert.equal(result.result.output, 'ran');
});

test('TaskTool emits typed task lifecycle runtime events', async () => {
  const runtimeRecords = [];
  const lifecycleHooks = new LifecycleHookBus({
    runtimeEvents: new RuntimeEventWriter({
      transcript: { appendPart: async (record) => runtimeRecords.push(record) },
      defaults: { sessionId: 'parent-session', cwd: '/repo' },
    }),
  });
  const tool = new TaskTool({
    agentCatalog: new AgentCatalog({ overrides: {} }),
    lifecycleHooks,
    runner: async () => ({ success: true, output: 'child done' }),
  });

  const result = await tool.execute({ prompt: 'Inspect parser behavior', agent: 'plan' }, {
    sessionId: 'parent-session',
    cwd: '/repo',
  });

  assert.equal(result.result.output, 'child done');
  assert.deepEqual(runtimeRecords.map((record) => record.data.type), [
    'task_started',
    'task_updated',
    'task_finished',
  ]);
  assert.equal(runtimeRecords[0].partType, 'runtime_event');
  assert.equal(runtimeRecords[0].data.data.taskId, result.task_id);
  assert.equal(runtimeRecords[0].data.data.agent, 'plan');
  assert.ok(runtimeRecords[0].data.data.promptHash);
  assert.equal(runtimeRecords[2].data.data.result.outputPreview, 'child done');
});

test('ToolRegistry exposes and dispatches task tool when configured', async () => {
  const registry = new ToolRegistry({
    enableTaskTool: true,
    agentCatalog: new AgentCatalog({ overrides: {} }),
    taskRunner: async ({ prompt, agent }) => ({ success: true, output: `${agent.id}:${prompt}` }),
    localTools: { executeLocalTool: async () => null },
  });

  const defs = await registry.getDefinitions({});
  const taskDef = defs.find((tool) => tool.name === 'task');
  assert.ok(taskDef);
  assert.match(taskDef.description, /build:/);

  const result = await registry.execute('task', { prompt: 'Create summary', agent: 'summary' }, {
    sessionId: 'parent-session',
    cwd: '/repo',
  });
  assert.equal(result.agent, 'summary');
  assert.equal(result.result.output, 'summary:Create summary');
});

test('runAgentLoop dispatches task tool through injected task runner', async () => {
  const taskCalls = [];
  let calls = 0;
  let sawTaskDefinition = false;
  const provider = {
    type: 'fake-provider',
    async chat(params) {
      sawTaskDefinition = sawTaskDefinition || params.tools.some((tool) => tool.name === 'task');
      calls++;
      if (calls === 1) {
        return {
          content: 'I will delegate a review.',
          toolCalls: [{
            id: 'task-1',
            name: 'task',
            input: { prompt: 'Review the parser', agent: 'review' },
          }],
          stopReason: 'tool_use',
          provider: 'fake-provider',
          model: 'fake-model',
        };
      }
      return {
        content: 'Delegation complete.',
        toolCalls: [],
        stopReason: 'end_turn',
        provider: 'fake-provider',
        model: 'fake-model',
      };
    },
  };

  const result = await orchestrator.runAgentLoop('delegate review', {
    cwd: process.cwd(),
    provider,
    model: 'fake-model',
    maxTurns: 2,
    taskRunner: async ({ prompt, agent, taskId }) => {
      taskCalls.push({ prompt, agent: agent.id, taskId });
      return { success: true, output: 'child done' };
    },
  });

  assert.equal(result.success, true);
  assert.equal(sawTaskDefinition, true);
  const { PARENT_REPORT_CONTRACT } = require('../coding/task-tool');
  assert.deepEqual(taskCalls.map((call) => ({ prompt: call.prompt, agent: call.agent })), [
    { prompt: `Review the parser${PARENT_REPORT_CONTRACT}`, agent: 'review' },
  ]);
  assert.match(taskCalls[0].taskId, /^task_[0-9a-f]{8}$/);
});
