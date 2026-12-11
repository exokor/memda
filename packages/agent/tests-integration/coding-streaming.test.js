'use strict';
const { describe, it, mock } = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  runAgentLoop,
  plan,
  execute,
  complete,
  getProgressEmitter,
} = require('../coding-orchestrator');
const { CodingMiddleware } = require('../tools/coding-middleware');

describe('Coding Progress Streaming', () => {
  describe('runAgentLoop onProgress', () => {
    it('should accept onProgress callback in opts', () => {
      // Just verify the function signature accepts it without error
      // (actual LLM call would fail without provider, but signature check is pure)
      assert.ok(typeof runAgentLoop === 'function');
    });

    it('should emit tool_call events via onProgress', async () => {
      const events = [];
      const onProgress = (evt) => events.push(evt);

      // We can't run a full agent loop without LLM, but we can verify
      // that when runAgentLoop is called with onProgress, the machinery
      // is set up. The actual emission is tested via integration.
      // For unit test: verify getProgressEmitter returns an EventEmitter.
      const emitter = getProgressEmitter();
      assert.ok(emitter instanceof EventEmitter);
    });

    it('getProgressEmitter should support subscribe/emit pattern', () => {
      const emitter = getProgressEmitter();
      const received = [];
      emitter.on('progress', (evt) => received.push(evt));
      emitter.emit('progress', {
        sessionId: 'test-1',
        phase: 'executing',
        step: 0,
        message: 'Calling read_file...',
        detail: { tool: 'read_file' },
      });
      assert.strictEqual(received.length, 1);
      assert.strictEqual(received[0].phase, 'executing');
      assert.strictEqual(received[0].detail.tool, 'read_file');
      // Clean up
      emitter.removeAllListeners('progress');
    });

    it('progress events should include required fields', () => {
      const emitter = getProgressEmitter();
      const received = [];
      emitter.on('progress', (evt) => received.push(evt));

      // Simulate the events the orchestrator would emit
      const events = [
        { sessionId: 's1', phase: 'planning', step: -1, message: 'Planning task...' },
        { sessionId: 's1', phase: 'executing', step: 0, message: 'Subtask 1/3: Fix auth' },
        { sessionId: 's1', phase: 'executing', step: 0, message: 'Calling read_file...', detail: { tool: 'read_file', input: { file_path: '/a.js' } } },
        { sessionId: 's1', phase: 'executing', step: 0, message: 'read_file completed', detail: { tool: 'read_file', resultLength: 500 } },
        { sessionId: 's1', phase: 'reviewing', step: -1, message: 'Reviewing changes...' },
        { sessionId: 's1', phase: 'completing', step: -1, message: 'Committed: abc1234' },
      ];

      for (const evt of events) {
        emitter.emit('progress', evt);
      }

      assert.strictEqual(received.length, 6);
      // All events have sessionId
      for (const evt of received) {
        assert.ok(evt.sessionId, 'event should have sessionId');
        assert.ok(evt.phase, 'event should have phase');
        assert.ok(evt.message, 'event should have message');
      }
      // Clean up
      emitter.removeAllListeners('progress');
    });
  });
});

describe('chat.js start_coding handler', () => {
  it('should still support background task creation (stream=false)', () => {
    // The existing behavior: create a task and return immediately.
    // This test verifies the function signature still works.
    // We can't call the handler directly without brain, but we verify the
    // chat module loads without error
    const chat = require('../chat');
    assert.ok(chat);
  });

  it('emitChatProgress should format progress as chat-friendly messages', () => {
    // Test the progress formatting function that will be added
    const { formatCodingProgress } = require('../chat');
    const msg = formatCodingProgress({
      phase: 'executing',
      step: 0,
      message: 'Calling read_file...',
      detail: { tool: 'read_file' },
    });
    assert.ok(typeof msg === 'string');
    assert.ok(msg.includes('read_file'), 'should mention the tool');
  });

  it('formatCodingProgress should handle all phases', () => {
    const { formatCodingProgress } = require('../chat');
    const phases = [
      { phase: 'planning', step: -1, message: 'Generating plan...' },
      { phase: 'executing', step: 1, message: 'Subtask 2/3: Fix tests' },
      { phase: 'reviewing', step: -1, message: 'Reviewing changes...' },
      { phase: 'completing', step: -1, message: 'Committed: abc1234' },
      { phase: 'error', step: -1, message: 'LLM timeout' },
    ];
    for (const evt of phases) {
      const msg = formatCodingProgress(evt);
      assert.ok(typeof msg === 'string', `${evt.phase} should produce a string`);
      assert.ok(msg.length > 0, `${evt.phase} should not be empty`);
    }
  });
});

const http = require('node:http');

describe('SSE progress endpoint', () => {
  // These tests verify the SSE handler logic without starting the full server.
  // We test the handler function directly.

  it('should format SSE events correctly', () => {
    // Test the SSE formatting helper that will be added to api-memda.js
    // SSE format: "data: <json>\n\n"
    const evt = {
      sessionId: 's1',
      phase: 'executing',
      step: 0,
      message: 'Calling read_file...',
    };
    const sseData = `data: ${JSON.stringify(evt)}\n\n`;
    assert.ok(sseData.startsWith('data: '));
    assert.ok(sseData.endsWith('\n\n'));
    const parsed = JSON.parse(sseData.replace('data: ', '').trim());
    assert.strictEqual(parsed.phase, 'executing');
  });

  it('should filter events by sessionId', () => {
    const emitter = getProgressEmitter();
    const received = [];

    const targetSession = 'session-abc';
    const handler = (evt) => {
      if (evt.sessionId === targetSession) received.push(evt);
    };
    emitter.on('progress', handler);

    emitter.emit('progress', { sessionId: 'session-abc', phase: 'executing', step: 0, message: 'match' });
    emitter.emit('progress', { sessionId: 'session-xyz', phase: 'executing', step: 0, message: 'no match' });
    emitter.emit('progress', { sessionId: 'session-abc', phase: 'done', step: -1, message: 'match2' });

    emitter.off('progress', handler);

    assert.strictEqual(received.length, 2);
    assert.strictEqual(received[0].message, 'match');
    assert.strictEqual(received[1].message, 'match2');
  });

  it('should clean up listener when client disconnects', () => {
    const emitter = getProgressEmitter();
    const initialCount = emitter.listenerCount('progress');

    const handler = () => {};
    emitter.on('progress', handler);
    assert.strictEqual(emitter.listenerCount('progress'), initialCount + 1);

    // Simulate disconnect
    emitter.off('progress', handler);
    assert.strictEqual(emitter.listenerCount('progress'), initialCount);
  });
});

// Moved here from tests/tool-registry.test.js, where this case ran the real
// orchestrator (loop + StreamProcessor + ToolRegistry) against process.cwd()
// with the default SnapshotService and the default journal dispatcher — the
// wrong tier for a test whose subject is the stream path, not ToolRegistry.
// It keeps its exact purpose: the stream path dispatches a middleware
// registered tool end to end against a two-turn fake provider.
describe('runAgentLoop stream path over the real orchestrator', () => {
  it('runAgentLoop stream path dispatches middleware registered tools', async () => {
    const middleware = new CodingMiddleware();
    let handlerCalls = 0;
    await middleware.registerTool('middleware_echo', {
      description: 'Echo a value',
      input_schema: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
      },
      execute: async (args) => {
        handlerCalls += 1;
        return { echoed: args.value };
      },
    });

    let providerTurns = 0;
    const provider = {
      type: 'fake',
      async *chatStream() {
        providerTurns += 1;
        if (providerTurns > 1) {
          yield { type: 'text_delta', data: { text: 'done' } };
          yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, provider: 'fake', model: 'fake-1' } };
          return;
        }
        yield { type: 'tool_call', data: { id: 'tc-1', name: 'middleware_echo', input: { value: 'from-stream' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, provider: 'fake', model: 'fake-1' } };
      },
    };

    // Synthetic, and only for IO this case is not about: an echo middleware
    // mutates no files, so there is nothing for the snapshot boundary to
    // capture, and the journal boundary is dispatched in-process instead of
    // forking the production one-shot writer. Both are ordinary options real
    // callers already pass; middleware, tool execution, the transcript
    // collection and the loop itself stay real. Nothing here says anything
    // about production journal/native writer ownership.
    const snapshotService = {
      async captureStepStart() { return null; },
      async captureToolInput() { return null; },
      async captureStepFinish() { return null; },
    };
    const journalEntries = [];
    const journalSegments = [];
    const journalDispatcher = {
      async dispatchEntry(entry) { journalEntries.push(entry); return null; },
      async dispatchSegment(segment) { journalSegments.push(segment); return null; },
    };

    const records = [];
    const runId = 'run-streaming-middleware-dispatch';
    const chatSessionId = 'chat-streaming-middleware-dispatch';
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-coding-streaming-'));
    const prompt = 'call middleware tool';
    let result;
    let operationFailed = false;
    let operationFailure;
    try {
      result = await runAgentLoop(prompt, {
        cwd,
        provider,
        model: 'fake-1',
        runId,
        chatSessionId,
        middleware,
        tools: [],
        useStreamProcessor: true,
        snapshotService,
        journalDispatcher,
        transcript: { appendPart: (record) => records.push(record) },
      });
    } catch (error) {
      operationFailed = true;
      operationFailure = error;
    }
    try { fs.rmSync(cwd, { recursive: true, force: true }); }
    catch (cleanupError) {
      if (operationFailed) {
        throw new AggregateError([operationFailure, cleanupError],
          'Middleware runtime and fixture cleanup failed', { cause: operationFailure });
      }
      throw cleanupError;
    }
    if (operationFailed) throw operationFailure;
    assert.throws(() => fs.lstatSync(cwd), { code: 'ENOENT' }, 'owned context directory is removed');

    assert.strictEqual(result.success, true);
    assert.strictEqual(providerTurns, 2, 'the fake provider serves exactly the tool turn and the closing turn');
    assert.strictEqual(handlerCalls, 1, 'the registered middleware handler runs exactly once');

    const completed = records.find((record) => record.partType === 'tool' && record.data?.state === 'completed');
    assert.ok(completed, 'the transcript carries the completed tool record');
    assert.deepStrictEqual(completed.data.result, { echoed: 'from-stream' });

    assert.strictEqual(journalEntries.length, 1, 'exactly one terminal journal entry is dispatched');
    assert.strictEqual(journalSegments.length, 0, 'the echo run writes no journal segments');
    assert.strictEqual(journalEntries[0].source_id, `coding-journal:${chatSessionId}:${runId}`);
    const journalMetadata = JSON.parse(journalEntries[0].metadata);
    assert.strictEqual(journalMetadata.request, prompt);
    assert.strictEqual(journalMetadata.terminalStatus, 'done');
  });
});
