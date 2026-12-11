'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { useTempMemdaSessionsDir } = require('./helpers/temp-memda-sessions');

const {
  resolveRuntimeMode,
  filterToolsForRuntimeMode,
  runtimeModeInstructions,
} = require('../coding/runtime-mode');
const orchestrator = require('../coding-orchestrator');

useTempMemdaSessionsDir();

test('resolveRuntimeMode normalizes agent, master, and mixed aliases', () => {
  assert.equal(resolveRuntimeMode({ runtimeMode: 'coder' }, {}).id, 'agent');
  assert.equal(resolveRuntimeMode({ runtimeMode: 'orchestrator' }, {}).id, 'master');
  assert.equal(resolveRuntimeMode({ runtimeMode: 'hybrid' }, {}).id, 'mixed');
  assert.equal(resolveRuntimeMode({}, { MEMDA_CODING_RUNTIME_MODE: 'supervisor' }).id, 'master');
});

test('filterToolsForRuntimeMode hides delegation for agent and direct edits for master', () => {
  const tools = [
    { name: 'read_file' },
    { name: 'edit_file' },
    { name: 'apply_patch' },
    { name: 'run_shell' },
    { name: 'task' },
    { name: 'update_todos' },
  ];

  assert.deepEqual(filterToolsForRuntimeMode(tools, 'agent').map((tool) => tool.name), [
    'read_file',
    'edit_file',
    'apply_patch',
    'run_shell',
    'update_todos',
  ]);
  assert.deepEqual(filterToolsForRuntimeMode(tools, 'master').map((tool) => tool.name), [
    'read_file',
    'run_shell',
    'task',
    'update_todos',
  ]);
  assert.deepEqual(filterToolsForRuntimeMode(tools, 'mixed').map((tool) => tool.name), tools.map((tool) => tool.name));
});

test('runtimeModeInstructions describes the active contract', () => {
  assert.match(runtimeModeInstructions('master'), /master of coding agents/);
  assert.match(runtimeModeInstructions('agent'), /Delegation is unavailable/);
  assert.match(runtimeModeInstructions('mixed'), /mixed coding agent and coordinator/);
});

test('runAgentLoop exposes task only in master or mixed runtime modes', async () => {
  const seen = [];
  const provider = {
    type: 'fake-provider',
    async chat(params) {
      seen.push(params.tools.map((tool) => tool.name).sort());
      return {
        content: 'done',
        toolCalls: [],
        stopReason: 'end_turn',
        provider: 'fake-provider',
        model: 'fake-model',
      };
    },
  };

  const base = {
    cwd: process.cwd(),
    provider,
    model: 'fake-model',
    maxTurns: 2,
  };

  const agent = await orchestrator.runAgentLoop('act directly', { ...base, runtimeMode: 'agent' });
  const master = await orchestrator.runAgentLoop('delegate this', { ...base, runtimeMode: 'master' });
  const mixed = await orchestrator.runAgentLoop('mix work', { ...base, runtimeMode: 'mixed' });

  assert.equal(agent.runtimeMode, 'agent');
  assert.equal(master.runtimeMode, 'master');
  assert.equal(mixed.runtimeMode, 'mixed');
  assert.equal(seen[0].includes('task'), false);
  assert.equal(seen[1].includes('task'), true);
  assert.equal(seen[1].includes('edit_file'), false);
  assert.equal(seen[2].includes('task'), true);
  assert.equal(seen[2].includes('edit_file'), true);
});
