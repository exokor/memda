'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  detectRestoreInterruption,
  detectRestoreInterruptionFromEntries,
  gateRestoreInterruption,
} = require('../lib/restore-interruption-detector');

function assistantText(text, timestamp = '2026-06-08T01:00:00.000Z') {
  return {
    type: 'assistant',
    timestamp,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
  };
}

function codexAssistant(text, phase = 'commentary', timestamp = '2026-06-08T02:00:00.000Z') {
  return {
    type: 'response_item',
    timestamp,
    payload: {
      type: 'message',
      role: 'assistant',
      phase,
      content: [{ type: 'output_text', text }],
    },
  };
}

function codexToolOutput(output = 'ok', timestamp = '2026-06-08T02:00:00.000Z') {
  return {
    type: 'response_item',
    timestamp,
    payload: {
      type: 'function_call_output',
      call_id: 'call_1',
      output,
    },
  };
}

function claudeUserText(text, timestamp = '2026-06-08T03:00:00.000Z') {
  return {
    type: 'user',
    timestamp,
    message: { role: 'user', content: text },
  };
}

test('does not mark a transcript interrupted when assistant continued after tool result', () => {
  const result = detectRestoreInterruptionFromEntries([
    {
      type: 'user',
      timestamp: '2026-06-08T01:00:00.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }],
      },
    },
    assistantText('Validated and committed.', '2026-06-08T01:00:05.000Z'),
  ]);

  assert.equal(result.interrupted, false);
  assert.equal(result.lastEventKind, 'assistant');
});

test('marks restore interrupted when the last semantic event is a tool result', () => {
  const result = detectRestoreInterruptionFromEntries([
    assistantText('I will edit the file.'),
    {
      type: 'user',
      timestamp: '2026-06-08T01:32:33.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'The file has been updated.' }],
      },
    },
    { type: 'last-prompt', timestamp: '2026-06-08T01:32:34.000Z', content: 'metadata only' },
  ]);

  assert.equal(result.interrupted, true);
  assert.equal(result.reason, 'tool_result_without_assistant_continuation');
  assert.equal(result.lastEventKind, 'tool_result');
});

test('marks restore interrupted when a background task completed without assistant continuation', () => {
  const result = detectRestoreInterruptionFromEntries([
    assistantText('Waiting for the profile window.'),
    {
      type: 'queue-operation',
      operation: 'enqueue',
      timestamp: '2026-06-08T01:32:21.186Z',
      content: '<task-notification><status>completed</status><summary>Background command completed</summary></task-notification>',
    },
    { type: 'ai-title', timestamp: '2026-06-08T01:32:22.000Z', content: 'metadata only' },
  ]);

  assert.equal(result.interrupted, true);
  assert.equal(result.reason, 'background_task_completed_without_assistant_continuation');
  assert.equal(result.lastEventKind, 'background_task_completed');
});

test('marks restore interrupted when assistant requested a tool and no result followed', () => {
  const result = detectRestoreInterruptionFromEntries([
    {
      type: 'assistant',
      timestamp: '2026-06-08T01:20:00.000Z',
      message: {
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', name: 'Edit', id: 'toolu_3', input: { file_path: 'x' } }],
      },
    },
  ]);

  assert.equal(result.interrupted, true);
  assert.equal(result.reason, 'assistant_tool_use_without_result');
});

test('marks Codex restore interrupted when the last semantic event is a tool output', () => {
  const result = detectRestoreInterruptionFromEntries([
    {
      type: 'response_item',
      timestamp: '2026-06-08T02:00:00.000Z',
      payload: { type: 'function_call', name: 'exec_command', call_id: 'call_1' },
    },
    codexToolOutput('tests passed', '2026-06-08T02:00:05.000Z'),
  ]);

  assert.equal(result.interrupted, true);
  assert.equal(result.reason, 'tool_result_without_assistant_continuation');
  assert.equal(result.lastEventKind, 'tool_result');
});

test('marks Codex restore interrupted when commentary has no final response', () => {
  const result = detectRestoreInterruptionFromEntries([
    codexToolOutput('tests passed', '2026-06-08T02:00:05.000Z'),
    codexAssistant('The fast tests passed. I am validating the real transcript files now.', 'commentary', '2026-06-08T02:00:10.000Z'),
  ]);

  assert.equal(result.interrupted, true);
  assert.equal(result.reason, 'codex_commentary_without_final_response');
  assert.equal(result.lastEventKind, 'codex_assistant_commentary');
});

test('does not mark Codex interrupted when a final answer follows tool output', () => {
  const result = detectRestoreInterruptionFromEntries([
    codexToolOutput('ok', '2026-06-08T02:00:05.000Z'),
    codexAssistant('Done.', 'final_answer', '2026-06-08T02:00:10.000Z'),
  ]);

  assert.equal(result.interrupted, false);
  assert.equal(result.lastEventKind, 'assistant');
});

test('does not mark Codex interrupted when task_complete follows commentary', () => {
  const result = detectRestoreInterruptionFromEntries([
    codexAssistant('Wrapping up.', 'commentary', '2026-06-08T02:00:10.000Z'),
    {
      type: 'event_msg',
      timestamp: '2026-06-08T02:00:12.000Z',
      payload: { type: 'task_complete', last_agent_message: 'Done.' },
    },
  ]);

  assert.equal(result.interrupted, false);
  assert.equal(result.lastEventKind, 'assistant');
});

test('does not mark Codex turn-aborted control records as interrupted', () => {
  const result = detectRestoreInterruptionFromEntries([
    {
      type: 'response_item',
      timestamp: '2026-06-08T02:00:00.000Z',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>' }],
      },
    },
  ]);

  // A user abort is a completed outcome, not a restart interruption
  assert.equal(result.interrupted, false);
  assert.equal(result.lastEventKind, 'codex_turn_aborted');
});

test('Codex turn_aborted event_msg, Claude "[Request interrupted by user]" and tool-use abort results are not interrupted', () => {
  const ev = detectRestoreInterruptionFromEntries([{ type: 'event_msg', timestamp: '2026-06-08T02:00:00.000Z', payload: { type: 'turn_aborted', reason: 'interrupted' } }]);
  assert.equal(ev.interrupted, false);
  assert.equal(ev.lastEventKind, 'codex_turn_aborted');
  const user = detectRestoreInterruptionFromEntries([claudeUserText('[Request interrupted by user]')]);
  assert.equal(user.interrupted, false);
  assert.equal(user.lastEventKind, 'user');
  const tr = detectRestoreInterruptionFromEntries([{
    type: 'user', timestamp: '2026-06-08T03:00:00.000Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '[Request interrupted by user for tool use]' }] },
  }]);
  assert.equal(tr.interrupted, false);
  assert.equal(tr.lastEventKind, 'tool_result');
});

test('gateRestoreInterruption truth table', () => {
  const now = Date.parse('2026-06-08T12:00:00.000Z');
  const staleMs = 2 * 60 * 60 * 1000;
  const v = (ageMs) => ({ interrupted: true, reason: 'tool_result_without_assistant_continuation', observedAt: now - ageMs });
  const listed = { inFlight: [{ id: 's1', since: 1, source: 'turn' }] };
  assert.deepEqual(gateRestoreInterruption(v(3 * 3600e3), { marker: listed, sessionId: 's1', now, staleMs }), v(3 * 3600e3));
  const notListed = gateRestoreInterruption(v(1000), { marker: listed, sessionId: 's2', now, staleMs });
  assert.equal(notListed.interrupted, false);
  assert.equal(notListed.suppressedBy, 'not-in-flight');
  const stale = gateRestoreInterruption(v(3 * 3600e3), { marker: null, sessionId: 's1', now, staleMs });
  assert.equal(stale.interrupted, false);
  assert.equal(stale.suppressedBy, 'stale');
  assert.equal(gateRestoreInterruption(v(10 * 60e3), { marker: null, sessionId: 's1', now, staleMs }).interrupted, true);
  // marker without inFlight is treated as no marker
  assert.equal(gateRestoreInterruption(v(3 * 3600e3), { marker: { reason: 'x' }, sessionId: 's1', now, staleMs }).suppressedBy, 'stale');
  assert.equal(gateRestoreInterruption(v(10 * 60e3), { marker: { reason: 'x' }, sessionId: 's1', now, staleMs }).interrupted, true);
  const ok = { interrupted: false };
  assert.equal(gateRestoreInterruption(ok, { marker: listed, sessionId: 's2', now, staleMs }), ok);
});

test('META: the same transcript tail is flagged at boot 1 (in flight) and not at boot 2 (revived idle)', () => {
  const now = Date.parse('2026-06-08T03:05:00.000Z');
  const staleMs = 2 * 60 * 60 * 1000;
  const tail = [claudeUserText('please run it', '2026-06-08T03:00:00.000Z')];
  const detect = () => detectRestoreInterruptionFromEntries(tail, { now });
  const boot1 = gateRestoreInterruption(detect(), { marker: { inFlight: [{ id: 'sess', since: 1, source: 'turn' }] }, sessionId: 'sess', now, staleMs });
  assert.equal(boot1.interrupted, true);
  const boot2 = gateRestoreInterruption(detect(), { marker: { inFlight: [] }, sessionId: 'sess', now: now + 60e3, staleMs });
  assert.equal(boot2.interrupted, false);
  assert.equal(boot2.suppressedBy, 'not-in-flight');
});

test('does not mark a completed Claude local command as an interrupted user prompt', () => {
  const command = claudeUserText(
    '<command-message>compact</command-message>\n<command-name>/compact</command-name>',
    '2026-06-08T03:00:00.000Z',
  );

  for (const stream of ['stdout', 'stderr']) {
    const result = detectRestoreInterruptionFromEntries([
      command,
      claudeUserText(
        `<local-command-${stream}>Compacted local context.</local-command-${stream}>`,
        '2026-06-08T03:00:01.000Z',
      ),
    ]);

    assert.equal(result.interrupted, false, stream);
    assert.equal(result.lastEventKind, 'local_command_completed', stream);
    assert.equal(result.lastEventTimestamp, '2026-06-08T03:00:01.000Z', stream);
  }
});

test('still marks a slash skill invocation interrupted when no result or assistant response follows', () => {
  const result = detectRestoreInterruptionFromEntries([
    claudeUserText(
      '<command-message>example-skill</command-message>\n<command-name>/example-skill</command-name>',
      '2026-06-08T03:10:00.000Z',
    ),
  ]);

  assert.equal(result.interrupted, true);
  assert.equal(result.reason, 'user_prompt_without_assistant_response');
  assert.equal(result.lastEventKind, 'user');
});

test('falls back to Claude cwd plus resume id when agent_sessions lookup is unavailable', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restore-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restore-cwd-'));
  const agentSessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const projectEntry = fs.realpathSync(cwd).replace(/\/\./g, '/-').replace(/\//g, '-');
  const projectDir = path.join(homeDir, '.claude', 'projects', projectEntry);
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, `${agentSessionId}.jsonl`), [
    JSON.stringify(assistantText('Waiting for background validation.')),
    JSON.stringify({
      type: 'queue-operation',
      operation: 'enqueue',
      timestamp: '2026-06-08T03:00:00.000Z',
      content: '<task-notification><status>completed</status></task-notification>',
    }),
    '',
  ].join('\n'));

  const result = detectRestoreInterruption({
    db: { prepare() { throw new Error('database locked'); } },
    task: {
      session_id: 'ctm-session-id',
      cwd,
      args: ['--resume', agentSessionId],
    },
    agentType: 'claude',
    homeDir,
  });

  assert.equal(result.interrupted, true);
  assert.equal(result.reason, 'background_task_completed_without_assistant_continuation');
  assert.equal(result.agentSessionId, '');
  assert.match(result.jsonlPath, new RegExp(`${agentSessionId}\\.jsonl$`));
});

test('falls back to Claude .bak transcript when the live jsonl is absent', () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restore-home-bak-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restore-cwd-bak-'));
  const agentSessionId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
  const projectEntry = fs.realpathSync(cwd).replace(/\/\./g, '/-').replace(/\//g, '-');
  const projectDir = path.join(homeDir, '.claude', 'projects', projectEntry);
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, `${agentSessionId}.jsonl.bak`), [
    JSON.stringify({
      type: 'user',
      timestamp: '2026-06-08T03:10:00.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_bak', content: 'done' }],
      },
    }),
    '',
  ].join('\n'));

  const result = detectRestoreInterruption({
    db: null,
    task: {
      session_id: 'ctm-session-id',
      cwd,
      args: JSON.stringify(['--resume', agentSessionId]),
    },
    agentType: 'claude',
    homeDir,
  });

  assert.equal(result.interrupted, true);
  assert.equal(result.reason, 'tool_result_without_assistant_continuation');
  assert.match(result.jsonlPath, /\.jsonl\.bak$/);
});

// ---------------------------------------------------------------------------------------------
// A lost background task: the stopped-task notification shapes.
//
// The tail shape: a background command is killed while no turn runs, then Claude Code writes the
// notification as a USER row with no request. The detector must classify that row as a lost task
// rather than a human prompt, and the restore gate must not suppress it as "not-in-flight" — otherwise
// the session sits idle with its background work silently gone.
// ---------------------------------------------------------------------------------------------

const STOPPED_TASK_NOTIFICATION = [
  '<task-notification>',
  '<task-id>task-example-0001</task-id>',
  '<tool-use-id>toolu_example_0001</tool-use-id>',
  '<status>stopped</status>',
  "<summary>Background shell command didn't finish before the previous session ended</summary>",
  '<note>No completion record was found for this task.</note>',
  '</task-notification>',
].join('\n');

// The three scenario rows, plus the assistant row that preceded them.
function incidentTail({ status = 'stopped', afterAssistant = false } = {}) {
  const notification = STOPPED_TASK_NOTIFICATION.replace('<status>stopped</status>', `<status>${status}</status>`);
  const entries = [
    assistantText('Waiting for the gate.', '2026-01-02T03:04:00.000Z'),
    { type: 'queue-operation', operation: 'enqueue', timestamp: '2026-01-02T03:04:01.000Z', content: notification },
    { type: 'queue-operation', operation: 'dequeue', timestamp: '2026-01-02T03:04:01.100Z' },
    { type: 'user', timestamp: '2026-01-02T03:04:01.200Z', message: { role: 'user', content: notification } },
  ];
  if (afterAssistant) entries.push(assistantText('The gate failed; re-running it.', '2026-01-02T03:04:17.000Z'));
  return entries;
}

test('a stopped task notification classifies as background_task_lost_without_continuation', () => {
  const result = detectRestoreInterruptionFromEntries(incidentTail());

  assert.equal(result.interrupted, true);
  assert.equal(result.reason, 'background_task_lost_without_continuation');
  assert.equal(result.lastEventKind, 'background_task_lost');
  assert.equal(result.taskId, 'task-example-0001');
  assert.equal(result.status, 'stopped');
  assert.equal(result.summary, "Background shell command didn't finish before the previous session ended");
});

test('the gate never suppresses a lost background task', () => {
  const observedAtMs = Date.parse('2026-01-02T03:04:05.000Z');
  const verdict = detectRestoreInterruptionFromEntries(incidentTail());
  // A marker that lists ANOTHER session (the `not-in-flight` suppression)...
  const notInFlight = gateRestoreInterruption(verdict, {
    marker: { inFlight: [{ id: 'some-other-session', since: 1, source: 'turn' }] },
    sessionId: 'c0de0012',
    now: observedAtMs + 30 * 60e3,
    staleMs: 2 * 60 * 60 * 1000,
  });
  assert.equal(notInFlight.interrupted, true);
  assert.equal(notInFlight.suppressedBy, undefined);
  assert.equal(notInFlight.reason, 'background_task_lost_without_continuation');
  // ...and no marker at all, with the observed record hours old, is still not stale.
  const noMarker = gateRestoreInterruption(verdict, {
    marker: null,
    sessionId: 'c0de0012',
    now: observedAtMs + 6 * 60 * 60 * 1000,
    staleMs: 2 * 60 * 60 * 1000,
  });
  assert.equal(noMarker.interrupted, true);
  assert.equal(noMarker.suppressedBy, undefined);
  assert.equal(noMarker.taskId, 'task-example-0001');
});

test('a completed task notification keeps its own kind and reason', () => {
  const completed = detectRestoreInterruptionFromEntries([
    assistantText('Waiting for the profile window.'),
    { type: 'queue-operation', operation: 'enqueue', timestamp: '2026-01-02T03:04:01.000Z', content: STOPPED_TASK_NOTIFICATION.replace('<status>stopped</status>', '<status>completed</status>') },
  ]);
  assert.equal(completed.reason, 'background_task_completed_without_assistant_continuation');
  assert.equal(completed.lastEventKind, 'background_task_completed');

  // A completed notification is never the lost-task verdict, whichever row carries it.
  const userRow = detectRestoreInterruptionFromEntries(incidentTail({ status: 'completed' }));
  assert.notEqual(userRow.reason, 'background_task_lost_without_continuation');
});

test('an assistant record after the stopped notification is not a lost task', () => {
  const result = detectRestoreInterruptionFromEntries(incidentTail({ afterAssistant: true }));

  assert.equal(result.interrupted, false);
  assert.equal(result.lastEventKind, 'assistant');
});
