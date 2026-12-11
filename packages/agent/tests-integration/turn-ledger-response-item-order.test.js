'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { StreamProcessor } = require('../coding/stream-processor');

test('StreamProcessor awaits canonical provider lifecycle persistence before outward events', async () => {
  const operations = [];
  const lifecycleRecorder = {
    async observeProviderEvent(event) {
      operations.push(`persist:${event.type}`);
    },
  };
  const provider = {
    type: 'fake',
    async chat() {
      return {
        content: 'Done.',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { input: 1, output: 1 },
        provider: 'fake',
        model: 'fake-1',
      };
    },
  };
  const processor = new StreamProcessor({
    provider,
    model: 'fake-1',
    lifecycleRecorder,
    artifactStore: false,
    emitLaneEvents: false,
  });
  processor.on('event', (event) => operations.push(`emit:${event.type}`));

  await processor.runTurn({
    sessionId: 'session-1',
    cwd: process.cwd(),
    system: 'system',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
  });

  const persistedStart = operations.indexOf('persist:step_start');
  const emittedStart = operations.indexOf('emit:step_start');
  const persistedFinish = operations.indexOf('persist:finish');
  const emittedFinish = operations.indexOf('emit:finish');
  assert.notEqual(persistedStart, -1);
  assert.notEqual(persistedFinish, -1);
  assert.ok(persistedStart < emittedStart);
  assert.ok(persistedFinish < emittedFinish);
});

test('StreamProcessor persists the canonical tool terminal before projecting tool_result', async () => {
  const operations = [];
  const lifecycleRecorder = {
    async observeProviderEvent() {},
    async recordToolTerminal(event) {
      operations.push(`persist:${event.callId}:${event.verdict}`);
    },
  };
  const processor = new StreamProcessor({
    provider: {
      type: 'fake',
      async *chatStream() {
        yield { type: 'tool_call', data: { id: 'tool-1', name: 'read_file', input: { file_path: 'README.md' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use' } };
      },
    },
    model: 'fake-1',
    lifecycleRecorder,
    toolExecutor: async () => ({ content: 'read README.md' }),
    artifactStore: false,
    emitLaneEvents: false,
  });
  processor.on('event', (event) => operations.push(`emit:${event.type}`));

  await processor.runTurn({
    sessionId: 'session-tool-1',
    cwd: process.cwd(),
    system: 'system',
    messages: [{ role: 'user', content: 'read it' }],
    tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
  });

  const persisted = operations.indexOf('persist:tool-1:succeeded');
  const projected = operations.indexOf('emit:tool_result');
  assert.notEqual(persisted, -1);
  assert.notEqual(projected, -1);
  assert.ok(persisted < projected);
});

test('processor-owned tool results survive earlier executor progress without losing their envelope or live projection', async () => {
  const { createTurnLedgerRecorder } = require('../coding/turn-ledger/recorder');
  for (const failed of [false, true]) {
    const persisted = [];
    const outward = [];
    const recorder = createTurnLedgerRecorder({
      sessionId: 'session-authority', turnId: 'turn-authority',
      appendEvent: async event => { persisted.push(event); return event; },
    });
    await recorder.start({ messageId: 'prompt-authority', prompt: 'read it' });
    const result = failed ? { error: 'fixture read failed' } : { content: 'read README.md' };
    const processor = new StreamProcessor({
      provider: {
        type: 'fake',
        async *chatStream() {
          yield { type: 'tool_call', data: { id: 'tool-authority', name: 'read_file', input: { file_path: 'README.md' } } };
          yield { type: 'finish', data: { stopReason: 'tool_use' } };
        },
      },
      model: 'fake-1', lifecycleRecorder: recorder,
      toolExecutor: async () => {
        await recorder.observeProgress({
          type: failed ? 'tool_failed' : 'tool_finished',
          data: { toolCallId: 'tool-authority', name: 'read_file', ok: !failed, result },
        });
        return result;
      },
      artifactStore: false, emitLaneEvents: false,
    });
    processor.on('event', event => { if (event.type === 'tool_result') outward.push(event); });
    await processor.runTurn({
      sessionId: 'session-authority', cwd: process.cwd(), system: 'system',
      messages: [{ role: 'user', content: 'read it' }],
      tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
    });
    assert.equal(outward.length, 1, `the ${failed ? 'failed' : 'successful'} result reaches live clients`);
    assert.equal(Boolean(outward[0].error), failed, 'flat result preserves actual failure truth');
    const terminals = persisted.filter(event => /^tool\.call\.(completed|failed|blocked|canceled)$/.test(event.type));
    assert.equal(terminals.length, 1, 'one authority writes exactly one terminal');
    assert.equal(terminals[0].type, failed ? 'tool.call.failed' : 'tool.call.completed');
    assert.match(terminals[0].payload.outputRef, /^sha256:/, 'the authoritative envelope is durably identified');
  }
});
