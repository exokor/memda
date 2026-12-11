'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CodingTranscript } = require('../coding/transcript-writer');
const { WorkspaceReplay } = require('../coding/workspace-replay');
const orchestrator = require('../coding-orchestrator');

test('CodingTranscript writes session metadata, messages, and typed parts as JSONL', async () => {
  const { sessionsDir, repoDir, cleanup } = makeWorkspace();
  try {
    const replay = new WorkspaceReplay({ sessionsDir, now: fixedClock() });
    const transcript = new CodingTranscript({
      sessionId: 'coding-s1',
      replay,
      cwd: repoDir,
      modelId: 'deepseek-v4-pro',
      modelProvider: 'deepseek',
      runtimeMode: 'mixed',
      now: fixedClock(),
    });

    await transcript.ensureSession({ label: 'Fix tests' });
    await transcript.appendUserMessage('Fix the tests');
    const tool = await transcript.appendToolCall({ id: 'tool-1', name: 'read_file', input: { path: 'app.js' } });
    await transcript.appendToolResult({ id: 'tool-1', name: 'read_file', result: 'ok', durationMs: 7 });
    await transcript.appendApprovalRequest({ approvalId: 'approval-1', toolCallId: 'tool-1', tool: 'run_shell', command: 'npm test' });
    await transcript.appendApprovalResponse({ approvalId: 'approval-1', decision: 'allow', message: 'approved' });
    await transcript.appendCompaction({ summary: 'Kept repo context', tokensBefore: 1000, tokensAfter: 200 });
    await transcript.appendSkillEvent({ skill: 'ctm-dev', action: 'test', status: 'started' });
    await transcript.appendLaneEvent({ name: 'session.running', confidence: 'high' });
    await transcript.appendRuntimeThread({ threadId: 'thread-1', status: 'created' });
    await transcript.appendRuntimeTurn({ threadId: 'thread-1', turnId: 'turn-1', status: 'in_progress' });
    await transcript.appendRuntimeItem({ threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', status: 'completed' });
    await transcript.appendRuntimeEvent({ threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', name: 'text_delta' });
    await transcript.appendRuntimeError(new Error('transient provider failure'));
    await transcript.appendTurnComplete({ stopReason: 'end_turn', usage: { input: 3, output: 2 }, cost: 0.01, latencyMs: 42 });
    await transcript.appendAssistantMessage('Done', { tokens: { input: 3, output: 2 } });

    const range = await replay.replayRange('coding-s1');
    assert.deepEqual(range.records.map((entry) => entry.record.seq), range.records.map((_, index) => index));
    const state = await replay.rebuildState('coding-s1');
    assert.equal(state.meta.runtimeMode, 'mixed');
    assert.equal(state.meta.modelId, 'deepseek-v4-pro');
    assert.deepEqual(state.messages.map((message) => message.role), ['user', 'assistant']);
    assert.deepEqual(state.messages.map((message) => message.text), ['Fix the tests', 'Done']);
    assert.equal(tool.record.data.toolCallId, 'tool-1');
    assert.equal(state.tools.length, 2);
    assert.deepEqual(state.tools.map((part) => part.partType), ['tool_call', 'tool_result']);
    assert.equal(state.tools[0].data.name, 'read_file');
    assert.equal(state.permissions.length, 2);
    assert.deepEqual(state.permissions.map((part) => part.partType), ['approval_request', 'approval_response']);
    assert.equal(state.parts.some((part) => part.partType === 'compaction'), true);
    assert.equal(state.parts.some((part) => part.partType === 'skill_event'), true);
    assert.equal(state.parts.some((part) => part.partType === 'lane_event' && part.data.status === 'running'), true);
    assert.equal(state.runtime.threads[0].threadId, 'thread-1');
    assert.equal(state.runtime.turns[0].turnId, 'turn-1');
    assert.equal(state.runtime.items[0].itemId, 'item-1');
    assert.equal(state.runtime.events[0].name, 'text_delta');
    assert.equal(state.runtime.latestSeq, state.runtime.events[0].seq);
    assert.equal(state.errors.length, 1);
    assert.equal(state.usage[0].input, 3);
  } finally {
    cleanup();
  }
});

test('CodingTranscript can write child task sessions through the same replay spine', async () => {
  const { sessionsDir, repoDir, cleanup } = makeWorkspace();
  try {
    const replay = new WorkspaceReplay({ sessionsDir, now: fixedClock() });
    const transcript = new CodingTranscript({ sessionId: 'parent-s1', replay, cwd: repoDir, now: fixedClock() });

    await transcript.appendPart('child-s1', 'subtask', { state: 'created', parent_id: 'parent-s1' }, { cwd: repoDir });

    assert.equal(fs.existsSync(path.join(sessionsDir, 'child-s1.jsonl')), true);
    const state = await replay.rebuildState('child-s1');
    assert.equal(state.parts[0].partType, 'subtask');
    assert.equal(state.parts[0].data.parent_id, 'parent-s1');
  } finally {
    cleanup();
  }
});

test('CodingTranscript stamps runtime diagnostics and explicit undefined timestamps', async () => {
  const { sessionsDir, repoDir, cleanup } = makeWorkspace();
  try {
    const now = () => '2026-08-03T16:30:00.000Z';
    const replay = new WorkspaceReplay({ sessionsDir, now });
    const transcript = new CodingTranscript({
      sessionId: 'timestamp-contract',
      replay,
      cwd: repoDir,
      now,
    });

    await transcript.appendDiagnostic({ source: 'stream', message: 'degraded' }, { timestamp: undefined });
    await transcript.append({ type: 'memda_part', partType: 'event', timestamp: undefined, data: {} });
    await transcript.appendRuntimeEvent(
      { type: 'text_delta', data: { text: 'already stamped' } },
      { timestamp: '2026-08-03T16:29:59.000Z' },
    );

    const range = await replay.replayRange('timestamp-contract');
    const records = range.records.map((entry) => entry.record);
    assert.ok(records.length >= 4);
    for (const record of records.slice(0, -1)) {
      assert.equal(record.timestamp, '2026-08-03T16:30:00.000Z');
      assert.equal(Number.isNaN(Date.parse(record.timestamp)), false);
    }
    assert.equal(records.at(-1).timestamp, '2026-08-03T16:29:59.000Z');
  } finally {
    cleanup();
  }
});

test('runAgentLoop persists canonical user, stream, and assistant transcript records', async () => {
  const { sessionsDir, repoDir, cleanup } = makeWorkspace();
  try {
    const replay = new WorkspaceReplay({ sessionsDir, now: fixedClock() });
    const transcript = new CodingTranscript({
      sessionId: 'loop-s1',
      replay,
      cwd: repoDir,
      runtimeMode: 'agent',
      now: fixedClock(),
    });
    const provider = {
      type: 'fake',
      async *chatStream() {
        yield { type: 'text_delta', data: { text: 'persisted answer' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 7, output: 5 }, model: 'fake-1', provider: 'fake' } };
      },
    };

    const result = await orchestrator.runAgentLoop('persist this run', {
      cwd: repoDir,
      provider,
      model: 'fake-1',
      tools: [],
      mode: 'review',
      runtimeMode: 'agent',
      transcript,
      runSessionId: 'loop-s1',
    });

    assert.equal(result.success, true);
    const state = await replay.rebuildState('loop-s1');
    assert.equal(state.meta.runtimeMode, 'agent');
    assert.deepEqual(state.messages.map((message) => message.role), ['user', 'assistant']);
    assert.deepEqual(state.messages.map((message) => message.text), ['persist this run', 'persisted answer']);
    assert.ok(state.parts.some((part) => part.partType === 'step_start'));
    assert.ok(state.parts.some((part) => part.partType === 'lane_event' && part.data.name === 'session.running'));
    assert.ok(state.runtime.turns.some((turn) => turn.status === 'completed'));
    assert.ok(state.runtime.items.some((item) => item.status === 'completed' && item.name === 'assistant_message'));
    assert.ok(state.parts.some((part) => part.partType === 'text' && part.data.text === 'persisted answer'));
    assert.ok(state.parts.some((part) => part.partType === 'step_finish'));
  } finally {
    cleanup();
  }
});

test('runAgentLoop can leave canonical chat messages to CTM while keeping runtime parts', async () => {
  const { sessionsDir, repoDir, cleanup } = makeWorkspace();
  try {
    const replay = new WorkspaceReplay({ sessionsDir, now: fixedClock() });
    const transcript = new CodingTranscript({
      sessionId: 'loop-ctm-owned',
      replay,
      cwd: repoDir,
      runtimeMode: 'agent',
      now: fixedClock(),
    });
    const provider = {
      type: 'fake',
      async *chatStream() {
        yield { type: 'text_delta', data: { text: 'ctm owned answer' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 4, output: 3 }, model: 'fake-1', provider: 'fake' } };
      },
    };

    const result = await orchestrator.runAgentLoop('ctm owns this turn', {
      cwd: repoDir,
      provider,
      model: 'fake-1',
      tools: [],
      mode: 'review',
      runtimeMode: 'agent',
      transcript,
      runSessionId: 'loop-ctm-owned',
      transcriptMessageOwner: 'ctm',
      externalTranscriptMessages: true,
    });

    assert.equal(result.success, true);
    const state = await replay.rebuildState('loop-ctm-owned');
    assert.deepEqual(state.messages, []);
    assert.ok(state.parts.some((part) => part.partType === 'step_start'));
    assert.ok(state.parts.some((part) => part.partType === 'text' && part.data.text === 'ctm owned answer'));
    assert.ok(state.runtime.items.some((item) => item.status === 'completed' && item.name === 'assistant_message'));
  } finally {
    cleanup();
  }
});

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-coding-transcript-'));
  const sessionsDir = path.join(root, 'sessions');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  return {
    root,
    sessionsDir,
    repoDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function fixedClock() {
  let n = 0;
  return () => `2026-04-29T10:00:${String(n++).padStart(2, '0')}.000Z`;
}
