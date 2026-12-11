'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { projectCodexToolCalls } = require('../agent-runners/codex');

test('codex runner projects command item start and terminal events as one tool lifecycle', () => {
  const toolCalls = projectCodexToolCalls([
    { type: 'thread.started', thread_id: 'thread-1' },
    { type: 'item.started', item: {
      id: 'item_0', type: 'command_execution', command: 'wc -c file', status: 'in_progress',
    } },
    { type: 'item.completed', item: {
      id: 'item_0', type: 'command_execution', command: 'wc -c file',
      aggregated_output: '16\n', exit_code: 0, status: 'completed',
    } },
    { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'done' } },
  ]);

  assert.deepEqual(toolCalls, [{
    id: 'item_0', toolCallId: 'item_0', name: 'codex.command_execution',
    input: { command: 'wc -c file' }, status: 'completed',
    result: { status: 'completed', exitCode: 0, output: '16\n' },
  }]);
});

test('codex runner bounds projected command output', () => {
  const [toolCall] = projectCodexToolCalls([{ type: 'item.completed', item: {
    id: 'item_big', type: 'command_execution', command: 'generate',
    aggregated_output: 'x'.repeat(20_000), exit_code: 1, status: 'failed',
  } }]);
  assert.equal(toolCall.result.output.length, 8192);
  assert.equal(toolCall.result.outputTruncated, true);
  assert.equal(toolCall.status, 'failed');
});
