'use strict';

const assert = require('node:assert/strict');

const MIN_SERIALIZED_BYTES = 1.2 * 1024 * 1024;
const LOG_ENTRY_COUNT = 400;

function buildProductionShapedLargeCodingTurnResult(overrides = {}) {
  const log = Array.from({ length: LOG_ENTRY_COUNT }, (_, index) => ({
    seq: 63000 + index,
    ts: `2026-08-06T01:${String(index % 60).padStart(2, '0')}:00.000Z`,
    type: index === LOG_ENTRY_COUNT - 1 ? 'runtime.turn.completed' : 'tool_result',
    data: {
      toolCallId: `fixture-tool-${index}`,
      output: `step ${index}: ${'x'.repeat(3300)}`,
      ...(index === LOG_ENTRY_COUNT - 1 ? { stopReason: 'end_turn' } : {}),
    },
  }));
  const result = {
    reply: 'Coding turn completed successfully.',
    output: 'Coding turn completed successfully.',
    messageId: 'fixture-message-id',
    model: 'fixture-model',
    provider: 'fixture-provider',
    latencyMs: 6_720_000,
    tokens: { input: 500000, output: 50000 },
    completion: { status: 'changed' },
    outcome: { status: 'success' },
    changedFiles: ['packages/agent/example.js'],
    codingRunId: 'fixture-coding-run',
    sessionId: 'fixture-session',
    runtimeMode: 'coding',
    log,
    toolCalls: log.map((entry) => ({ id: entry.data.toolCallId, result: entry.data.output })),
    ...overrides,
  };
  assert.ok(Buffer.byteLength(JSON.stringify(result)) >= MIN_SERIALIZED_BYTES);
  return result;
}

module.exports = {
  LOG_ENTRY_COUNT,
  MIN_SERIALIZED_BYTES,
  buildProductionShapedLargeCodingTurnResult,
};
