'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createInitialTurnSnapshot,
  createTurnEvent,
  reduceTurnEvent,
} = require('../coding/turn-ledger/reducer');
const { createTurnLedgerRecorder } = require('../coding/turn-ledger/recorder');
const { createControllerTurnRecorder, runDurableGoalWithLedger } = require('../coding/turn-ledger/controller-integration');

function harness({ mode = 'agentic' } = {}) {
  const events = [];
  let snapshot = createInitialTurnSnapshot({ sessionId: 'session-1', turnId: 'turn-1' });
  const appendEvent = async (input) => {
    const event = createTurnEvent({
      eventId: `event-${events.length + 1}`,
      occurredAt: '2026-08-30T00:00:00.000Z',
      seq: snapshot.lastSeq + 1,
      ...input,
    });
    snapshot = reduceTurnEvent(snapshot, event);
    events.push(event);
    return { event, snapshot, duplicate: false, delivery: { ok: true } };
  };
  const recorder = createTurnLedgerRecorder({
    appendEvent,
    sessionId: 'session-1',
    turnId: 'turn-1',
    mode,
  });
  return { recorder, events, getSnapshot: () => snapshot };
}

test('records a complete agentic turn in canonical order', async () => {
  const { recorder, events, getSnapshot } = harness();
  await recorder.start({
    messageId: 'user-1',
    prompt: 'Publish the site.',
    attachments: [{ id: 'image-1', mediaType: 'image/png', storageObjectId: 'sha256:image' }],
  });
  await recorder.recordToolTerminal({
    callId: 'tool-1', name: 'run_shell', verdict: 'succeeded',
    envelope: { ok: true, toolCallId: 'tool-1', outputForModel: { exitCode: 0 } },
  });
  await recorder.finalize({
    response: {
      output: 'Prepared the site; publishing was blocked by policy.',
      toolCalls: [{ id: 'tool-1', name: 'run_shell', status: 'done', result: { exitCode: 0 } }],
      externalActionLedger: {
        actions: [{ id: 'push-1', domain: 'git', operation: 'push', status: 'blocked', reason: 'enterprise_security_hook' }],
      },
      changedFiles: ['site/index.html'],
      runOutcome: 'delivered_unverified',
    },
    outcome: {
      status: 'completed_with_changes',
      success: true,
      reason: 'changed_unverified',
      hasAnswer: true,
      finalAnswerAuthor: 'model',
      verified: false,
      changedFiles: ['site/index.html'],
    },
  });

  assert.deepEqual(events.map((event) => event.type), [
    'turn.accepted',
    'message.user.created',
    'attachment.bound',
    'tool.call.started',
    'tool.call.completed',
    'verification.recorded',
    'external_action.recorded',
    'artifact.recorded',
    'message.assistant.completed',
    'turn.completed',
  ]);
  const snapshot = getSnapshot();
  assert.equal(snapshot.state, 'completed');
  assert.equal(snapshot.terminal.answerMessageId, 'answer-turn-1');
  assert.equal(snapshot.facts.find((fact) => fact.type === 'external_action.recorded').payload.status, 'blocked');
});

test('no model answer produces a harness notice and failed terminal, never completed', async () => {
  const { recorder, events, getSnapshot } = harness();
  await recorder.start({ messageId: 'user-1', prompt: 'Do the work.' });
  await recorder.finalize({
    response: { reply: 'Memda summary: work ran but no final answer was produced.', toolCalls: [] },
    outcome: {
      status: 'failed',
      success: false,
      reason: 'agent_finished_without_answer',
      hasAnswer: false,
      finalAnswerAuthor: 'harness',
      verified: false,
      changedFiles: [],
    },
  });

  assert.deepEqual(events.slice(-2).map((event) => event.type), ['system.notice', 'turn.failed']);
  assert.equal(events.some((event) => event.type === 'turn.completed'), false);
  assert.equal(getSnapshot().state, 'failed');
  assert.equal(getSnapshot().terminal.reason, 'agent_finished_without_answer');
});

test('failed turn preserves a delivered model answer without claiming success', async () => {
  const { recorder, events, getSnapshot } = harness();
  await recorder.start({ messageId: 'user-1', prompt: 'Diagnose it.' });
  await recorder.finalize({
    response: { output: 'The provider failed after the diagnostic completed.', toolCalls: [] },
    outcome: {
      status: 'failed', success: false, reason: 'provider_network',
      hasAnswer: true, finalAnswerAuthor: 'model', verified: false, changedFiles: [],
    },
  });

  assert.deepEqual(events.slice(-2).map((event) => event.type), ['message.assistant.completed', 'turn.failed']);
  assert.equal(getSnapshot().terminal.hasAnswer, true);
  assert.equal(getSnapshot().terminal.answerMessageId, 'answer-turn-1');
  assert.equal(getSnapshot().terminal.status, 'failed');
});

test('typed blocked finalization persists a distinct turn.blocked terminal with remaining work', async () => {
  const { recorder, events, getSnapshot } = harness();
  await recorder.start({ messageId: 'user-1', prompt: 'Publish the site.' });
  await recorder.finalize({
    response: {
      output: 'The site is prepared, but publishing still needs access.', toolCalls: [],
      finalizationResult: {
        schemaVersion: 2, verdict: 'blocked', summary: 'Publishing needs access.',
        claimResults: [], evidenceRefs: [], remainingWork: ['grant deploy access'],
      },
    },
    outcome: {
      status: 'blocked', success: false, reason: 'agent_run_blocked', hasAnswer: true,
      finalAnswerAuthor: 'model', verified: false, changedFiles: [],
    },
  });
  assert.equal(events.at(-1).type, 'turn.blocked');
  assert.equal(events.at(-1).payload.finalizationResult.verdict, 'blocked');
  assert.deepEqual(events.at(-1).payload.finalizationResult.remainingWork, ['grant deploy access']);
  assert.equal(getSnapshot().state, 'blocked');
});

test('progress tool lifecycle is not duplicated when final result repeats the same call', async () => {
  const { recorder, events } = harness();
  await recorder.start({ messageId: 'user-1', prompt: 'Read it.' });
  await recorder.observeProgress({ type: 'tool_started', callId: 'tool-1', name: 'read_file' });
  await recorder.observeProgress({ type: 'tool_finished', callId: 'tool-1', outputRef: 'artifact-1' });
  await recorder.finalize({
    response: {
      output: 'Read successfully.',
      toolCalls: [{ id: 'tool-1', name: 'read_file', status: 'done' }],
      changedFiles: [],
      runOutcome: 'delivered_unverified',
    },
    outcome: {
      status: 'read_only_answer', success: true, reason: 'answer_delivered',
      hasAnswer: true, finalAnswerAuthor: 'model', verified: false, changedFiles: [],
    },
  });

  assert.equal(events.filter((event) => event.type === 'tool.call.started').length, 1);
  assert.equal(events.filter((event) => event.type === 'tool.call.completed').length, 1);
});

test('command mode records deterministic command-runtime answer', async () => {
  const { recorder, getSnapshot } = harness({ mode: 'command' });
  await recorder.start({ messageId: 'user-1', prompt: '/compact' });
  await recorder.finalizeCommand({ output: 'Compaction complete.', command: 'compact' });
  assert.equal(getSnapshot().state, 'completed');
  assert.equal(getSnapshot().messages['answer-turn-1'].author, 'command_runtime');
  assert.equal(getSnapshot().terminal.outcome, 'command_completed');
});

test('permission progress becomes an explicit wait and resume state', async () => {
  const { recorder, getSnapshot } = harness();
  await recorder.start({ messageId: 'user-1', prompt: 'Run it.' });
  await recorder.observeProgress({ type: 'permission_request', permId: 'perm-1', tool: 'run_shell' });
  assert.equal(getSnapshot().state, 'waiting_permission');
  await recorder.observeProgress({ type: 'permission_resolved', permId: 'perm-1', decision: 'allow' });
  assert.equal(getSnapshot().state, 'running');
  assert.deepEqual(getSnapshot().facts.slice(-2).map((fact) => fact.type), [
    'permission.requested',
    'permission.resolved',
  ]);
});

test('interrupt closes in-flight tools before the interrupted terminal', async () => {
  const { recorder, events, getSnapshot } = harness();
  await recorder.start({ messageId: 'user-1', prompt: 'Run it.' });
  await recorder.observeProgress({ type: 'tool_started', callId: 'tool-1', name: 'run_shell' });
  await recorder.finalizeInterrupted({ reason: 'user_stop', message: 'Cancelled' });

  assert.deepEqual(events.slice(-2).map((event) => event.type), ['tool.call.failed', 'turn.canceled']);
  assert.equal(getSnapshot().tools['tool-1'].state, 'failed');
  assert.equal(getSnapshot().state, 'canceled');
});

test('runtime error closes in-flight tools before the failed terminal', async () => {
  const { recorder, events, getSnapshot } = harness();
  await recorder.start({ messageId: 'user-1', prompt: 'Run it.' });
  await recorder.observeProgress({ type: 'tool_started', callId: 'tool-1', name: 'run_shell' });
  await recorder.finalizeFailed({ reason: 'provider_network', message: 'Network unavailable' });

  assert.deepEqual(events.slice(-2).map((event) => event.type), ['tool.call.failed', 'turn.failed']);
  assert.equal(getSnapshot().state, 'failed');
  assert.equal(getSnapshot().terminal.reason, 'provider_network');
});

test('canonical attachment and failure facts never persist local paths or credentials', async () => {
  const { recorder, events, getSnapshot } = harness();
  const fakeCredential = 'fake'.repeat(8);
  await recorder.start({
    messageId: 'user-1',
    prompt: 'Inspect it.',
    attachments: [{ id: 'image-1', mediaType: 'image/png', path: '/private/user/image.png' }],
  });
  await recorder.finalizeFailed({
    reason: 'provider_network',
    message: `Authorization: Bearer ${fakeCredential}`,
  });

  const attachment = events.find((event) => event.type === 'attachment.bound');
  assert.equal(attachment.payload.storageObjectId, '');
  assert.equal(JSON.stringify(attachment.payload).includes('/private/user'), false);
  assert.equal(getSnapshot().terminal.failureDetail.includes(fakeCredential), false);
  assert.match(getSnapshot().terminal.failureDetail, /REDACTED/);
});

test('durable goal attempt with an answer completes the user turn while the goal remains active', async () => {
  const events = [];
  const owner = {
    appendTurnLedgerEvent: async (event) => {
      events.push(event);
      return { event, snapshot: { lastSeq: events.length } };
    },
  };
  const result = await runDurableGoalWithLedger({
    request: { chatSessionId: 'session-goal', currentMessageId: 'turn-goal' },
    codingRunId: 'run-goal',
    prompt: 'Continue the goal.',
    brainOwnerClient: owner,
    run: async (onEvent) => {
      onEvent({ type: 'permission_request', permId: 'perm-1' });
      onEvent({ type: 'permission_resolved', permId: 'perm-1', decision: 'allow' });
      return {
        success: false,
        reply: 'Attempt finished; the goal continues.',
        output: 'Attempt finished; the goal continues.',
        hasAnswer: true,
        completion: { status: 'active', reason: 'goal_continues', hasAnswer: true },
      };
    },
  });

  assert.equal(result.hasAnswer, true);
  assert.equal(events.at(-1).type, 'turn.completed');
  assert.equal(events.at(-1).payload.outcome, 'attempt_finished');
});

test('provider attempt and explicit follow-up decisions are recorded once', async () => {
  const events = [];
  const recorder = createTurnLedgerRecorder({
    sessionId: 'session-model',
    turnId: 'turn-model',
    appendEvent: async (event) => {
      events.push({ ...event, seq: events.length + 1 });
      return event;
    },
  });
  await recorder.start({ messageId: 'user-model', prompt: 'inspect' });
  await recorder.observeProviderEvent({
    type: 'step_start',
    messageId: 'assistant-model',
    provider: 'fake',
    model: 'fake-1',
  });
  await recorder.observeProviderEvent({
    type: 'finish',
    messageId: 'assistant-model',
    data: { stopReason: 'tool_use', usage: { input: 2, output: 1 }, provider: 'fake', model: 'fake-1' },
  });
  await recorder.recordSamplingResult({
    stepId: 'step-model',
    needsFollowUp: { value: true, reason: 'tool_results', budgetSnapshot: { revision: 1 } },
  });
  await recorder.recordSamplingResult({
    stepId: 'step-model',
    needsFollowUp: { value: true, reason: 'tool_results', budgetSnapshot: { revision: 1 } },
  });

  assert.deepEqual(events.slice(-3).map((event) => event.type), [
    'model.attempt.started',
    'model.attempt.finished',
    'followup.decided',
  ]);
  assert.equal(events.at(-1).payload.reason, 'tool_results');
});

test('tool terminal verdict is exactly-once and conflicting replay fails closed', async () => {
  const events = [];
  const recorder = createTurnLedgerRecorder({
    sessionId: 'session-tool-terminal',
    turnId: 'turn-tool-terminal',
    appendEvent: async (event) => {
      events.push(event);
      return event;
    },
  });
  await recorder.start({ messageId: 'user-tool-terminal', prompt: 'inspect' });
  await recorder.observeProviderEvent({
    type: 'tool_call',
    data: { id: 'call-1', name: 'read_file', input: { file_path: 'README.md' } },
  });
  await recorder.recordToolTerminal({
    callId: 'call-1',
    name: 'read_file',
    verdict: 'blocked',
    envelope: { ok: false, toolCallId: 'call-1', error: 'permission denied', telemetry: { timestamp: 'first' } },
    error: 'permission denied',
  });
  await recorder.recordToolTerminal({
    callId: 'call-1',
    name: 'read_file',
    verdict: 'blocked',
    envelope: { ok: false, toolCallId: 'call-1', error: 'permission denied', telemetry: { timestamp: 'replay' } },
    error: 'permission denied',
  });
  assert.equal(events.filter((event) => event.type === 'tool.call.blocked').length, 1);
  await assert.rejects(
    recorder.recordToolTerminal({
      callId: 'call-1',
      name: 'read_file',
      verdict: 'succeeded',
      envelope: { ok: true, toolCallId: 'call-1' },
    }),
    (error) => error.code === 'TURN_TOOL_TERMINAL_CONFLICT',
  );
});

test('progress bridge preserves blocked and canceled terminal truth', async () => {
  const events = [];
  const recorder = createTurnLedgerRecorder({
    sessionId: 'session-progress-terminal',
    turnId: 'turn-progress-terminal',
    appendEvent: async (event) => { events.push(event); return event; },
  });
  await recorder.observeProgress({ type: 'tool_blocked', data: { callId: 'blocked-1', name: 'write_file', reason: 'policy' } });
  await recorder.observeProgress({ type: 'tool_canceled', data: { callId: 'canceled-1', name: 'run_shell', reason: 'steered' } });
  assert.deepEqual(
    events.filter((event) => event.type.startsWith('tool.call.')).map((event) => event.type),
    ['tool.call.started', 'tool.call.blocked', 'tool.call.started', 'tool.call.canceled'],
  );
});

// Delivery bookkeeping is off the turn's critical path.
function bookkeepingOwner(overrides = {}) {
  return {
    appendTurnLedgerEvent: async (event) => ({ event: { ...event, eventId: event.eventId }, snapshot: null }),
    markTurnLedgerOutboxDelivered: async () => {},
    recordTurnLedgerOutboxFailure: async () => {},
    ...overrides,
  };
}

test('a never-settling delivery mark does not delay the turn', async () => {
  const markCalls = [];
  const owner = bookkeepingOwner({
    markTurnLedgerOutboxDelivered: (...args) => { markCalls.push(args); return new Promise(() => {}); },
  });
  // The append path is microtasks only, so a recorder that does not wait on the mark wins
  // against the next macrotask; a recorder that awaited the never-settling mark would lose.
  const winner = await Promise.race([
    createControllerTurnRecorder({
      request: { currentMessageId: 'turn-bk', chatSessionId: 'session-bk' },
      codingRunId: 'run-bk', prompt: 'hi', brainOwnerClient: owner, onEvent: () => {},
    }).then(() => 'recorder'),
    new Promise((resolve) => { setImmediate(() => resolve('macrotask')); }),
  ]);
  assert.equal(winner, 'recorder');
  assert.ok(markCalls.length >= 2);
  assert.equal(typeof markCalls[0][0], 'string');
  assert.equal(markCalls[0][1], 'transport');
  assert.deepEqual(markCalls[0][2], { bestEffort: true });
});

test('a rejecting delivery mark never fails the turn and warns exactly once', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const owner = bookkeepingOwner({
    markTurnLedgerOutboxDelivered: async () => { throw new Error('owner busy'); },
  });
  const recorder = await createControllerTurnRecorder({
    request: { currentMessageId: 'turn-bk2', chatSessionId: 'session-bk2' },
    codingRunId: 'run-bk2', prompt: 'hi', brainOwnerClient: owner, onEvent: () => {},
  });
  await recorder.record('system.notice', { text: 'more' });
  await new Promise((resolve) => setImmediate(resolve));
  const lines = warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes('[turn-ledger] delivery mark failed'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /owner busy/);
});

test('an onEvent that throws records a best-effort failure without awaiting or failing the turn', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const failureCalls = [];
  const owner = bookkeepingOwner({
    recordTurnLedgerOutboxFailure: (...args) => { failureCalls.push(args); return new Promise(() => {}); },
  });
  const recorder = await createControllerTurnRecorder({
    request: { currentMessageId: 'turn-bk3', chatSessionId: 'session-bk3' },
    codingRunId: 'run-bk3', prompt: 'hi', brainOwnerClient: owner,
    onEvent: () => { throw new Error('transport closed'); },
  });
  assert.ok(recorder);
  assert.ok(failureCalls.length >= 2);
  assert.equal(failureCalls[0][1], 'transport');
  assert.equal(failureCalls[0][2].message, 'transport closed');
  assert.deepEqual(failureCalls[0][3], { bestEffort: true });
});

test('a failing terminal append never replaces the original durable-goal turn error', async () => {
  const original = Object.assign(new Error('E1 provider exploded'), { code: 'provider_network' });
  const owner = {
    appendTurnLedgerEvent: async (event) => {
      if (event.type === 'turn.failed') throw new Error('ledger writer busy');
      return { event, snapshot: { lastSeq: 1 } };
    },
  };
  await assert.rejects(
    runDurableGoalWithLedger({
      request: { chatSessionId: 'session-e1', currentMessageId: 'turn-e1' },
      codingRunId: 'run-e1',
      prompt: 'Do it.',
      brainOwnerClient: owner,
      run: async () => { throw original; },
    }),
    (error) => error === original && error.turnLedgerError === 'ledger writer busy',
  );
});

test('a failing interrupted terminal append keeps the original cancellation error', async () => {
  const original = Object.assign(new Error('Cancelled'), { code: 'MEMDA_CANCELLED' });
  const owner = {
    appendTurnLedgerEvent: async (event) => {
      if (event.type === 'turn.canceled') throw new Error('ledger writer busy');
      return { event, snapshot: { lastSeq: 1 } };
    },
  };
  await assert.rejects(
    runDurableGoalWithLedger({
      request: { chatSessionId: 'session-e2', currentMessageId: 'turn-e2' },
      codingRunId: 'run-e2',
      prompt: 'Do it.',
      brainOwnerClient: owner,
      run: async () => { throw original; },
    }),
    (error) => error === original && error.turnLedgerError === 'ledger writer busy',
  );
});

test('notice appends one non-terminal system.notice with redacted detail and leaves finalize working', async () => {
  const { recorder, events, getSnapshot } = harness();
  const fakeCredential = 'fake'.repeat(8);
  await recorder.start({ messageId: 'user-1', prompt: 'Hi.' });
  const before = events.length;
  await recorder.notice({ kind: 'workspace_revision_degraded', reason: 'capture_failed', detail: `Authorization: Bearer ${fakeCredential}`, code: 'X', cwd: '/w' });
  assert.equal(events.length, before + 1);
  const event = events.at(-1);
  assert.equal(event.type, 'system.notice');
  assert.match(event.payload.text, /Workspace snapshot unavailable/);
  assert.equal(Object.values(getSnapshot().messages).filter((m) => m.role === 'system' && m.author === 'harness').length, 1);
  assert.equal(event.payload.kind, 'workspace_revision_degraded');
  assert.equal(event.payload.reason, 'capture_failed');
  assert.equal(event.payload.code, 'X');
  assert.equal(event.payload.cwd, '/w');
  assert.ok(!JSON.stringify(event.payload).includes(fakeCredential));
  assert.equal(getSnapshot().terminal, null);
  await recorder.finalizeFailed({ reason: 'agent_runtime_failed', message: 'x' });
  assert.equal(getSnapshot().state, 'failed');
});
