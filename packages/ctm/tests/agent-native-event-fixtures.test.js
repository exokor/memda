'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Kernel = require('../lib/agent-session-kernel');
const { getAgentCapabilities } = require('../lib/agent-capabilities');
const { SessionStream } = require('../lib/session-stream');
const { normalizeWorkPayload, translateProviderRecord } = require('../lib/agent-native-event-normalizer');
const { decodeExecutorPathUri, nativeCodexWorkspaceActivity } = require('../lib/workspace-activity-adapter');

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'agent-native');
const PROVIDERS = ['memda', 'codex', 'claude', 'opencode'];

function loadFixture(provider) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, `${provider}.json`), 'utf8'));
}

// Sanitized real-shaped native completion: event_msg -> payload.type=item_completed ->
// payload.item CommandExecution (PascalCase), with the command/output fields the narrow
// activity boundary must drop. Paths are always /repo; identifiers and timestamps synthetic.
function nativeCompletion({
  id, cwd, source = 'unified_exec_startup', status = 'completed', exitCode = 0,
  thread = 'stream-codex', turn = 'native-turn-1',
  startedAtMs = 1792000000000, completedAtMs = 1792000001000,
  timestamp = '2026-07-14T11:00:00.000Z',
} = {}) {
  const item = {
    type: 'CommandExecution', id, cwd, parsed_cmd: [],
    command: ['/bin/zsh', '-c', 'pwd'],
    source, status,
  };
  if (exitCode !== undefined) item.exit_code = exitCode;
  return {
    type: 'event_msg', timestamp,
    payload: {
      type: 'item_completed', thread_id: thread, turn_id: turn,
      started_at_ms: startedAtMs, completed_at_ms: completedAtMs, item,
    },
  };
}

function nativeOptions(overrides = {}) {
  return {
    providerSessionId: 'stream-codex', actorId: 'stream-codex', actorRole: 'foreground',
    sourceId: 'codex:stream-codex', sourceEpoch: 'g1', byteStart: 100, byteEnd: 250,
    ...overrides,
  };
}

function canonicalFixture(provider) {
  const fixture = loadFixture(provider);
  return {
    fixture,
    events: Kernel.canonicalizeProviderRecords(provider, fixture.records, {
      sessionId: `acceptance-${provider}`,
      providerSessionId: `recorded-${provider}-session`,
    }),
  };
}

function streamToolFixture(provider) {
  const fixture = loadFixture(provider);
  const stream = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 50 });
  const providerSessionId = `stream-${provider}`;
  const state = stream._createSessionState(providerSessionId, `acceptance-${provider}`, '');
  const native = provider === 'codex'
    ? fixture.streamRecords
    : fixture.records.filter((record) => Array.isArray(record.message?.content) &&
      record.message.content.some((block) => block?.type === 'tool_use' || block?.type === 'tool_result'));
  const events = [];
  stream.on('event', (event) => events.push(Kernel.canonicalizeStreamEvent(event)));
  for (const record of native) stream._processEntry(providerSessionId, state, record);
  return events;
}

test('sanitized local recordings cover all four recognized coding providers', () => {
  for (const provider of PROVIDERS) {
    const fixture = loadFixture(provider);
    assert.equal(fixture.provider, provider);
    assert.equal(fixture.provenance.recorded, true);
    assert.equal(fixture.provenance.sanitized, true);
    assert.match(fixture.provenance.recordedAt, /^2026-07-14$/);
    assert.ok(fixture.provenance.cliVersion);
    assert.ok(fixture.provenance.sourceFormat);
    assert.ok(fixture.records.length >= 10, provider);
    const serialized = JSON.stringify(fixture);
    assert.doesNotMatch(serialized, /\/Users\/|@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|sk-[A-Za-z0-9]/,
      `${provider} fixture must not retain private paths, email addresses, or API keys`);
  }
});

test('recorded provider shapes normalize through one canonical kernel contract', () => {
  for (const provider of PROVIDERS) {
    const { events } = canonicalFixture(provider);
    assert.ok(events.length >= 12, provider);
    assert.deepEqual(events.map((event) => event.seq), events.map((_, index) => index + 1), provider);
    assert.ok(events.every((event) => event.schemaVersion === 2), provider);
    assert.ok(events.every((event) => event.sessionId === `acceptance-${provider}`), provider);
    assert.ok(events.some((event) => event.fidelity === 'native'), `${provider}: native fidelity`);
    assert.ok(events.some((event) => event.source === 'ctm-control'), `${provider}: CTM controls`);
    assert.ok(events.filter((event) => event.fidelity === 'native').every((event) => event.providerData),
      `${provider}: native provenance retained in bounded providerData`);
  }
});

test('real Claude and Codex stream records preserve named one-to-one tool identity', () => {
  for (const provider of ['claude', 'codex']) {
    const events = streamToolFixture(provider);
    const started = events.filter((event) => event.type === 'tool.started');
    const completed = events.filter((event) => event.type === 'tool.completed');
    assert.equal(started.length, 3, `${provider}: three starts`);
    assert.equal(completed.length, 3, `${provider}: three completions`);
    assert.equal(events.filter((event) => event.type === 'turn.complete').length, 0, `${provider}: no junk lifecycle type`);
    for (const start of started) {
      assert.ok(start.ids.toolCallId, `${provider}: started id`);
      assert.ok(start.data.toolName, `${provider}: started name`);
      assert.ok(start.data.inputSummary, `${provider}: started input summary`);
      const matches = completed.filter((event) => event.ids.toolCallId === start.ids.toolCallId);
      assert.equal(matches.length, 1, `${provider}: paired ${start.ids.toolCallId}`);
      assert.equal(matches[0].data.toolName, start.data.toolName, `${provider}: completion keeps name`);
    }
    if (provider === 'codex') {
      assert.equal(events.filter((event) => event.type === 'turn.completed').length, 1,
        'codex: task_complete maps to canonical lifecycle');
    }
  }
});

test('real-shaped Claude TodoWrite and Codex update_plan records normalize work identically', () => {
  const records = {
    claude: {
      type: 'assistant',
      uuid: 'claude-work-record',
      timestamp: '2026-07-16T12:00:00.000Z',
      message: {
        role: 'assistant',
        content: [{
          type: 'tool_use',
          id: 'todo-call-1',
          name: 'TodoWrite',
          input: { todos: [
            { content: 'Inspect the renderer', activeForm: 'Inspecting the renderer', status: 'in_progress' },
            { content: 'Run browser checks', status: 'pending' },
          ] },
        }],
      },
    },
    codex: {
      type: 'response_item',
      timestamp: '2026-07-16T12:00:01.000Z',
      payload: {
        type: 'function_call',
        name: 'update_plan',
        call_id: 'plan-call-1',
        arguments: JSON.stringify({ plan: [
          { step: 'Inspect the renderer', status: 'in_progress' },
          { step: 'Run browser checks', status: 'pending' },
        ] }),
      },
    },
  };

  for (const provider of ['claude', 'codex']) {
    const events = Kernel.canonicalizeProviderRecords(provider, [records[provider]], {
      sessionId: `work-${provider}`,
      providerSessionId: `${provider}-native-session`,
    });
    const work = events.find((event) => event.type === 'work.updated');
    assert.ok(work, `${provider}: work event`);
    assert.deepEqual(work.data.items, [
      { label: 'Inspect the renderer', status: 'in_progress' },
      { label: 'Run browser checks', status: 'pending' },
    ]);
    assert.equal(work.data.current, 'Inspect the renderer');
    assert.deepEqual(Object.keys(work.providerData).sort(), ['kind', 'toolCallId']);
    assert.doesNotMatch(JSON.stringify(work.providerData), /Run browser checks/);
  }
});

test('SessionStream emits normalized native work records on its production ingress', () => {
  const stream = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20 });
  const workEvents = [];
  stream.on('provider-event', (payload) => workEvents.push(payload));

  const claudeState = stream._createSessionState('claude-native', 'ctm-claude-work', '');
  stream._processEntry('claude-native', claudeState, {
    type: 'assistant', uuid: 'claude-native-work', message: { role: 'assistant', content: [{
      type: 'tool_use', id: 'todo-native', name: 'TodoWrite',
      input: { todos: [{ content: 'Test Claude', status: 'in_progress' }] },
    }] },
  });

  const codexState = stream._createSessionState('codex-native', 'ctm-codex-work', '');
  stream._processEntry('codex-native', codexState, {
    type: 'response_item', payload: {
      type: 'function_call', name: 'update_plan', call_id: 'plan-native',
      arguments: JSON.stringify({ plan: [{ step: 'Test Codex', status: 'in_progress' }] }),
    },
  });

  assert.deepEqual(workEvents.map((entry) => entry.provider), ['claude', 'codex']);
  assert.deepEqual(workEvents.map((entry) => entry.event.type), ['work.updated', 'work.updated']);
  assert.deepEqual(workEvents.map((entry) => entry.event.data.current), ['Test Claude', 'Test Codex']);
  assert.deepEqual(workEvents.map((entry) => entry.ctmSessionId), ['ctm-claude-work', 'ctm-codex-work']);
});

test('Claude Task and Agent fixture normalizes a nested subagent tree with parent approval lineage', () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'claude-subagents.json'), 'utf8'));
  const events = Kernel.canonicalizeProviderRecords('claude', fixture.records, {
    sessionId: 'ctm-subagent-tree', providerSessionId: 'claude-subagent-tree',
  });
  const updates = events.filter((event) => event.type === 'subagent.updated');
  const approval = events.find((event) => event.type === 'approval.requested');
  const latestById = new Map(updates.map((event) => [event.data.id, event]));

  assert.equal(updates.length, 4, 'three spawns and one completion');
  assert.deepEqual([...latestById.keys()].sort(), ['task-child-a', 'task-root-a', 'task-root-b']);
  assert.equal(latestById.get('task-child-a').data.parentId, 'task-root-a');
  assert.equal(latestById.get('task-child-a').data.type, 'general-purpose');
  assert.equal(latestById.get('task-root-b').data.status, 'completed');
  assert.equal(latestById.get('task-root-b').data.result, 'All focused browser checks passed.');
  assert.equal(approval.data.subagentId, 'task-child-a');
});

test('SessionStream production ingress emits durable subagent updates for Claude records', () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'claude-subagents.json'), 'utf8'));
  const stream = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20 });
  const emitted = [];
  stream.on('provider-event', (payload) => emitted.push(payload));
  const streamState = stream._createSessionState('claude-subagents-native', 'ctm-subagents-native', '');
  fixture.records.forEach((record) => stream._processEntry('claude-subagents-native', streamState, record));
  assert.equal(emitted.filter((entry) => entry.event.type === 'subagent.updated').length, 4);
  assert.ok(emitted.every((entry) => entry.ctmSessionId === 'ctm-subagents-native'));
});

test('work status normalization keeps active and terminal provider states distinct', () => {
  const payload = normalizeWorkPayload({ items: [
    { label: 'Queued', status: 'not_started' },
    { label: 'Stopping', status: 'stopping' },
    { label: 'Permission', status: 'awaiting_permission' },
    { label: 'Stopped', status: 'stopped' },
  ] });
  assert.deepEqual(payload.items.map((item) => item.status), [
    'pending', 'in_progress', 'blocked', 'cancelled',
  ]);
  assert.equal(payload.current, 'Stopping');
});

// ── Before this repair the native `event_msg`/`item_completed`/`CommandExecution` record was
// not recognized anywhere: `codexItem` lowercased `CommandExecution` to `commandexecution` and
// only matched `command_execution`, so the host-resolved nested `item.cwd` never reached the
// workspace selector.
test('decodes only host-local executor PathUris, never a remote or foreign namespace', () => {
  assert.deepEqual(decodeExecutorPathUri('file:///repo/.worktrees/feature-A/nested/checkout'),
    { ok: true, path: '/repo/.worktrees/feature-A/nested/checkout' });
  assert.deepEqual(decodeExecutorPathUri('file:///repo/with%20space'), { ok: true, path: '/repo/with space' });
  assert.deepEqual(decodeExecutorPathUri('file://localhost/repo'), { ok: true, path: '/repo' });
  assert.equal(decodeExecutorPathUri('file://remote-host/repo').reason, 'nonlocal_executor');
  assert.equal(decodeExecutorPathUri('https://example.test/repo').reason, 'invalid_path_uri');
  assert.equal(decodeExecutorPathUri('file:///repo/exec?turn=1').reason, 'invalid_path_uri');
  assert.equal(decodeExecutorPathUri('file:///repo/exec#fragment').reason, 'invalid_path_uri');
  assert.equal(decodeExecutorPathUri('/repo/not-a-uri').reason, 'invalid_path_uri');
  assert.equal(decodeExecutorPathUri('relative/path').reason, 'invalid_path_uri');
  assert.equal(decodeExecutorPathUri('file:///repo/\u0000nul').reason, 'invalid_path_uri');
  assert.equal(decodeExecutorPathUri(`file:///repo/${'x'.repeat(9000)}`).reason, 'invalid_path_uri');
  assert.equal(decodeExecutorPathUri('file:///C:/Windows/repo', { platform: 'darwin' }).reason,
    'nonlocal_executor', 'a Windows drive path decoded on POSIX names another platform');
  assert.equal(decodeExecutorPathUri(undefined).reason, 'invalid_path_uri');
  assert.equal(decodeExecutorPathUri(null).reason, 'invalid_path_uri');
});

test('native Codex completion projects one narrow executor-path activity', () => {
  const record = nativeCompletion({ id: 'exec-a', cwd: 'file:///repo/.worktrees/feature-A' });
  const result = nativeCodexWorkspaceActivity(record, nativeOptions());
  assert.equal(result.reason, undefined, result.reason);
  assert.equal(result.activity.eventId, 'codex:stream-codex:exec-a:execution-completed');
  assert.equal(result.activity.path, '/repo/.worktrees/feature-A');
  assert.equal(result.activity.evidenceKind, 'executor-cwd');
  assert.equal(result.activity.orderingKind, 'completion-observed');
  assert.equal(result.activity.phase, 'execution-completed');
  assert.equal(result.activity.sourceSeq, 100, 'sourceSeq is the byte position, not a render seq');
  assert.equal(result.activity.actorId, 'stream-codex');
  assert.equal(result.activity.actorRole, 'foreground');
  assert.equal(result.activity.observedAt, new Date(1792000001000).toISOString());
  assert.deepEqual(result.provenance, {
    byteStart: 100, byteEnd: 250, nativeThreadId: 'stream-codex', nativeTurnId: 'native-turn-1',
    startedAtMs: 1792000000000, completedAtMs: 1792000001000,
  });
  // Commands, output, environment and the raw provider payload must never cross this boundary.
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /\/bin\/zsh|aggregated_output|parsed_cmd/);
  assert.equal(Object.keys(result.activity).some((key) => /command|output|env|payload/i.test(key)), false);

  // The legacy item.completed / snake_case wrapper is recognized explicitly, not by guessing.
  const legacy = {
    type: 'item.completed', thread_id: 'stream-codex', turn_id: 'native-turn-1',
    timestamp: '2026-07-14T11:00:00.000Z',
    item: { type: 'command_execution', id: 'legacy-1', cwd: 'file:///repo/nested', source: 'agent', status: 'completed', exit_code: 0 },
  };
  const legacyResult = nativeCodexWorkspaceActivity(legacy, nativeOptions({ byteStart: 5, byteEnd: 9 }));
  assert.equal(legacyResult.activity.eventId, 'codex:stream-codex:legacy-1:execution-completed');
  assert.equal(legacyResult.activity.path, '/repo/nested');
  assert.equal(legacyResult.activity.sourceSeq, 5);
});

test('native completion rejects declined, unlaunched, remote and mismatched records explicitly', () => {
  const base = nativeOptions();
  const reason = (record, options = base) => nativeCodexWorkspaceActivity(record, options).reason;
  const at = (extra) => nativeCompletion({ id: 'exec-x', cwd: 'file:///repo/nested', ...extra });
  assert.equal(reason(at({ status: 'declined' })), 'not_executed');
  assert.equal(reason(at({ status: 'in_progress' })), 'not_executed');
  assert.equal(reason(at({ source: 'unified_exec_interaction' })), 'not_executed');
  assert.equal(reason(at({ source: 'user_shell' })), 'not_executed');
  assert.equal(reason(at({ source: null })), 'not_executed');
  assert.equal(reason(at({ source: 'unknown_future_source' })), 'not_executed');
  assert.equal(reason(at({ status: 'failed', exitCode: null })), 'not_executed',
    'a failed execution with no integer exit code proves no process ran');
  assert.ok(nativeCodexWorkspaceActivity(at({ status: 'failed', exitCode: 1 }), base).activity,
    'a failed execution WITH an integer exit code did run');
  assert.equal(reason(at({ cwd: 'file://remote-host/repo' })), 'nonlocal_executor');
  assert.equal(reason(at({ cwd: 'not-a-uri' })), 'invalid_path_uri');
  assert.equal(reason(at({ cwd: undefined })), 'invalid_path_uri');
  assert.equal(reason(at({ thread: 'some-other-thread' })), 'provider_thread_mismatch');
  assert.equal(reason(at({}), { ...base, byteEnd: base.byteStart }), 'invalid_source_cursor');
  assert.equal(reason(at({}), { ...base, byteStart: -1 }), 'invalid_source_cursor');
  assert.equal(reason(at({}), { ...base, byteStart: 1.5 }), 'invalid_source_cursor');
  assert.equal(reason({ type: 'event_msg', payload: { type: 'user_message', message: 'hi' } }), 'unsupported_record');
  assert.equal(reason({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'Reasoning', id: 'r' } } }),
    'unsupported_record');
});

test('the native normalizer recognizes the paginated wrapper without guessing the underscore conversion', () => {
  const events = translateProviderRecord('codex', nativeCompletion({ id: 'exec-normalized', cwd: 'file:///repo/nested' }), { index: 0 });
  const tool = events.find((event) => event.type === 'tool.completed');
  assert.ok(tool, 'the paginated item_completed record produces a tool completion');
  assert.equal(tool.toolCallId, 'exec-normalized');
  assert.equal(tool.toolName, 'Shell');
  assert.equal(tool.data.exitCode, 0);
  const legacy = translateProviderRecord('codex', {
    type: 'item.completed',
    item: { type: 'command_execution', id: 'legacy-normalized', command: 'npm test', status: 'completed', exit_code: 0 },
  }, { index: 0 });
  assert.equal(legacy.find((event) => event.type === 'tool.completed')?.toolCallId, 'legacy-normalized');
});

test('SessionStream delivers the native completion on the narrow side channel before display filters', () => {
  const stream = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20 });
  const activityEvents = [];
  const displayEvents = [];
  const providerEvents = [];
  stream.on('workspace-activity', (payload) => activityEvents.push(payload));
  stream.on('event', (evt) => displayEvents.push(evt));
  stream.on('provider-event', (payload) => providerEvents.push(payload));

  const state = stream._createSessionState('stream-codex', 'ctm-native-activity', '/tmp/rollout-native.jsonl');
  const nested = nativeCompletion({ id: 'exec-a', cwd: 'file:///repo/.worktrees/feature-A/nested/checkout' });
  stream._processEntry('stream-codex', state, nested, { byteStart: 10, byteEnd: 260, ino: 42, sourceFilePath: '/tmp/rollout-native.jsonl', identityVerified: true, readerId: 'reader-fixtures', resetSerial: 0 });

  assert.equal(activityEvents.length, 1, 'one completed execution yields exactly one narrow activity');
  const delivered = activityEvents[0];
  assert.equal(delivered.provider, 'codex');
  assert.equal(delivered.ctmSessionId, 'ctm-native-activity');
  assert.equal(delivered.providerSessionId, 'stream-codex');
  assert.equal(delivered.activity.path, '/repo/.worktrees/feature-A/nested/checkout');
  assert.equal(delivered.activity.sourceSeq, 10);
  assert.equal(delivered.activity.actorRole, 'foreground');
  assert.equal(delivered.provenance.sourceId, 'codex:stream-codex');
  assert.equal(delivered.provenance.sourceResetReason, null);
  assert.match(delivered.provenance.sourceFingerprint, /^[0-9a-f]{64}$/);
  const serialized = JSON.stringify(delivered);
  assert.doesNotMatch(serialized, /aggregated_output|\/bin\/zsh|parsed_cmd/,
    'the narrow envelope carries no command, output or provider payload');
  assert.equal(displayEvents.length, 0, 'the side channel fabricates no display/ring event');

  // The existing work/subagent side channel is untouched.
  stream._processEntry('stream-codex', state, {
    type: 'response_item', payload: {
      type: 'function_call', name: 'update_plan', call_id: 'plan-native-side',
      arguments: JSON.stringify({ plan: [{ step: 'Keep work events intact', status: 'in_progress' }] }),
    },
  }, { byteStart: 300, byteEnd: 460, ino: 42, sourceFilePath: '/tmp/rollout-native.jsonl', identityVerified: true, readerId: 'reader-fixtures', resetSerial: 0 });
  assert.deepEqual(providerEvents.map((entry) => entry.event.type), ['work.updated']);
  assert.equal(providerEvents[0].event.data.current, 'Keep work events intact');
  assert.equal(activityEvents.length, 1, 'an unrelated record adds no activity');
});

test('a completed execution from another native thread is rejected with one bounded diagnostic', () => {
  const stream = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20 });
  const rejections = [];
  stream.on('workspace-activity-rejected', (payload) => rejections.push(payload));
  const state = stream._createSessionState('stream-codex', 'ctm-native-activity', '/tmp/rollout-native.jsonl');
  // Same shape, but the payload belongs to a different thread: the stream may not claim it.
  stream._processEntry('stream-codex', state,
    nativeCompletion({ id: 'exec-foreign', cwd: 'file:///repo/nested', thread: 'other-thread' }),
    { byteStart: 1, byteEnd: 40, ino: 42, sourceFilePath: '/tmp/rollout-native.jsonl', identityVerified: true, readerId: 'reader-fixtures', resetSerial: 0 });
  assert.deepEqual(rejections.map((entry) => entry.reason), ['provider_thread_mismatch']);
  // A repeated identical disposition for the same session is coalesced, not logged per record.
  stream._processEntry('stream-codex', state,
    nativeCompletion({ id: 'exec-foreign-2', cwd: 'file:///repo/nested', thread: 'other-thread' }),
    { byteStart: 41, byteEnd: 80, ino: 42, sourceFilePath: '/tmp/rollout-native.jsonl', identityVerified: true, readerId: 'reader-fixtures', resetSerial: 0 });
  assert.equal(rejections.length, 1);
});


// The reader's provenance is the ONLY native authority. Bytes whose
// attribution was not proven — a legacy injected reader double with no descriptor stat, or a stat
// without a real inode — produce no workspace activity at all, and the narrow envelope carries the
// canonical transcript path plus the reader generation fence, never a command or an environment.
test('the side channel carries the reader generation fence and claims nothing without it', () => {
  const stream = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20 });
  const delivered = [];
  stream.on('workspace-activity', (payload) => delivered.push(payload));
  const state = stream._createSessionState('stream-codex', 'ctm-native-activity', '/tmp/rollout-native.jsonl');
  const record = nativeCompletion({ id: 'exec-fence', cwd: 'file:///repo/.worktrees/feature-A' });
  const proven = {
    byteStart: 10, byteEnd: 260, ino: 42, sourceFilePath: '/tmp/rollout-native.jsonl',
    identityVerified: true, readerId: 'reader-fixtures', resetSerial: 3, sourceResetReason: 'source_truncated',
    sourceSize: 4096,
  };
  stream._processEntry('stream-codex', state, record, proven);
  assert.equal(delivered.length, 1);
  const provenance = delivered[0].provenance;
  // The reader's proof must be COPIED into the envelope: the server re-checks it and the runtime
  // refuses any record whose attribution was not proven, so omitting it silently rejected every
  // real native completion.
  assert.equal(provenance.identityVerified, true);
  assert.equal(provenance.sourceSize, 4096);
  assert.equal(provenance.sourceFilePath, '/tmp/rollout-native.jsonl');
  assert.equal(provenance.ino, 42);
  assert.equal(provenance.readerId, 'reader-fixtures');
  assert.equal(provenance.resetSerial, 3);
  assert.equal(provenance.sourceResetReason, 'source_truncated');
  assert.equal(provenance.byteStart, 10);
  assert.equal(provenance.byteEnd, 260);
  assert.match(provenance.sourceFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(provenance.nativeThreadId, 'stream-codex');
  assert.equal(provenance.nativeTurnId, 'native-turn-1');
  assert.equal(provenance.startedAtMs, 1792000000000);
  assert.equal(provenance.completedAtMs, 1792000001000);

  // An unproven attribution (the legacy injected-reader case) is not evidence.
  for (const unproven of [
    { byteStart: 300, byteEnd: 460, ino: 42, sourceFilePath: '/tmp/rollout-native.jsonl', identityVerified: false, readerId: 'fake', resetSerial: 0 },
    { byteStart: 500, byteEnd: 660, ino: 0, sourceFilePath: '/tmp/rollout-native.jsonl', identityVerified: true, readerId: 'fake', resetSerial: 0 },
    { byteStart: 700, byteEnd: 860, sourceFilePath: '/tmp/rollout-native.jsonl', identityVerified: true, readerId: 'fake', resetSerial: 0 },
  ]) {
    stream._processEntry('stream-codex', state,
      nativeCompletion({ id: `exec-unproven-${unproven.byteStart}`, cwd: 'file:///repo/.worktrees/feature-B' }), unproven);
  }
  assert.equal(delivered.length, 1, 'unproven bytes never become native activity');
});

test('a started wrapper with a completed status is not execution evidence', () => {
  const stream = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20 });
  const delivered = [];
  stream.on('workspace-activity', (payload) => delivered.push(payload));
  const state = stream._createSessionState('stream-codex', 'ctm-native-activity', '/tmp/rollout-native.jsonl');
  const started = nativeCompletion({ id: 'exec-started', cwd: 'file:///repo/nested' });
  started.payload.type = 'item_started';
  started.type = 'item.started';
  stream._processEntry('stream-codex', state, started, {
    byteStart: 0, byteEnd: 120, ino: 42, sourceFilePath: '/tmp/rollout-native.jsonl',
    identityVerified: true, readerId: 'reader-fixtures', resetSerial: 0,
  });
  assert.deepEqual(delivered, [], 'a contradictory started wrapper is refused, not projected');
});

test('an unrepresentable native timestamp is refused instead of crashing the stream', () => {
  const { nativeCodexWorkspaceActivity } = require('../lib/workspace-activity-adapter');
  const base = nativeOptions();
  const record = nativeCompletion({ id: 'exec-ts', cwd: 'file:///repo/nested' });
  // 9.007e15 is a safe integer but beyond the ±8.64e15 Date range — toISOString() would throw.
  record.payload.completed_at_ms = 9007199254740991;
  record.payload.started_at_ms = 9007199254740991;
  delete record.timestamp;
  const result = nativeCodexWorkspaceActivity(record, base);
  assert.equal(result.activity, null);
  assert.equal(result.reason, 'unsupported_record');
  // A non-parseable fallback string is equally unusable.
  const stringy = nativeCompletion({ id: 'exec-ts2', cwd: 'file:///repo/nested' });
  delete stringy.payload.completed_at_ms;
  stringy.timestamp = 'not-a-timestamp';
  assert.equal(nativeCodexWorkspaceActivity(stringy, base).reason, 'unsupported_record');
  // A representable completion time still wins over the record timestamp.
  assert.ok(nativeCodexWorkspaceActivity(nativeCompletion({ id: 'exec-ts3', cwd: 'file:///repo/nested' }), base).activity);
});

// `getLinkedSource` is the real SessionStream's OWN current-link authority for a
// CTM <-> provider pair. It answers only for the pair currently linked, is a copied/immutable view,
// allocates no cache and touches no filesystem; an unknown, foreign or superseded pair gets null, so
// a read lane arriving before (or after) the live link can never be authorized by a stale path.
test('getLinkedSource exposes only the current link for an exact CTM/provider pair', () => {
  const stream = new SessionStream({ jsonlWatcher: null, sessions: new Map(), ringSize: 20 });
  assert.equal(typeof stream.getLinkedSource, 'function');
  // Missing operands and an entirely unlinked pair answer nothing.
  assert.equal(stream.getLinkedSource('', 'provider-1'), null);
  assert.equal(stream.getLinkedSource('ctm-1', ''), null);
  assert.equal(stream.getLinkedSource('ctm-1', 'provider-1'), null);

  stream.linkSession('ctm-1', 'provider-1');
  stream._state.get('provider-1').jsonlPath = '/repo/provider-1.jsonl';
  const linked = stream.getLinkedSource('ctm-1', 'provider-1');
  assert.deepEqual({ ...linked }, {
    ctmSessionId: 'ctm-1', providerSessionId: 'provider-1', filePath: '/repo/provider-1.jsonl',
  });
  assert.ok(Object.isFrozen(linked), 'the view is immutable');
  assert.notEqual(linked, stream._state.get('provider-1'), 'it is a copy, never the live state object');
  assert.notEqual(stream.getLinkedSource('ctm-1', 'provider-1'), linked, 'each call returns a fresh copy');

  // A wrong CTM id or a wrong provider is not this pair.
  assert.equal(stream.getLinkedSource('ctm-other', 'provider-1'), null);
  assert.equal(stream.getLinkedSource('ctm-1', 'provider-other'), null);
  assert.equal(stream.getLinkedSource('ctm-other', 'provider-other'), null);

  // A mapping that points at the provider while the provider's own state names a DIFFERENT CTM is
  // a retired link, not the authority.
  stream._ctmToAgent.set('ctm-stale', 'provider-1');
  assert.equal(stream.getLinkedSource('ctm-stale', 'provider-1'), null);

  // Linked but with no source file yet: the read lane must wait for the initial stream tail.
  stream.linkSession('ctm-2', 'provider-2');
  assert.equal(stream.getLinkedSource('ctm-2', 'provider-2'), null);

  // Relink: the superseded thread can no longer claim the tab's source; the new link can.
  stream.linkSession('ctm-1', 'provider-2');
  stream._state.get('provider-2').jsonlPath = '/repo/provider-2.jsonl';
  assert.equal(stream.getLinkedSource('ctm-1', 'provider-1'), null);
  assert.equal(stream.getLinkedSource('ctm-1', 'provider-2').filePath, '/repo/provider-2.jsonl');
});
