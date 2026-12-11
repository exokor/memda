'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildMemdaHistoryState,
  contextPolicyForEdit,
  projectHistoryView,
} = require('../public/js/memda-history-integrity');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readMemdaCtmHistory } = require('../lib/memda-ctm-history');

function msg(index, role, uuid, parentUuid, timestamp, content, extra = {}) {
  return {
    historyIndex: index,
    role,
    uuid,
    parentUuid,
    displayParentUuid: parentUuid,
    timestamp,
    content,
    ...extra,
  };
}

test('keeps immutable audit history while selecting a root replay branch', () => {
  const originalUser = msg(0, 'user', 'u1', '', '2026-07-12T03:00:00Z', 'design');
  const originalAnswer = msg(1, 'assistant', 'a1', 'u1', '2026-07-12T03:01:00Z', 'proposal');
  const originalContinue = msg(2, 'user', 'u2', 'a1', '2026-07-12T03:02:00Z', 'implement');
  const replay = msg(3, 'user', 'u3', '', '2026-07-12T14:00:00Z', 'implement edited');
  const replayAnswer = msg(4, 'assistant', 'a2', 'u3', '2026-07-12T14:01:00Z', 'failed');
  const source = [originalUser, originalAnswer, originalContinue, replay, replayAnswer];

  const state = buildMemdaHistoryState(source);

  assert.equal(state.auditEvents.length, 5);
  assert.deepEqual(state.activeBranchMessages.map((m) => m.uuid), ['u3', 'a2']);
  assert.equal(state.counts.events, 5);
  assert.equal(state.counts.prompts, 3);
  assert.equal(state.counts.rootBranches, 2);
  assert.equal(state.counts.activeBranchMessages, 2);
  assert.notStrictEqual(state.auditEvents, source);
  assert.deepEqual(source.map((m) => m.uuid), ['u1', 'a1', 'u2', 'u3', 'a2']);
});

test('moves timestamp-zero orphan runtime activity to diagnostics', () => {
  const orphan = msg(0, 'system', 'err1', '', 0, 'Memda runtime: Tool failed', {
    runtimeDiagnostic: { severity: 'error' },
  });
  const user = msg(1, 'user', 'u1', '', '2026-07-12T03:00:00Z', 'hello');
  const answer = msg(2, 'assistant', 'a1', 'u1', '2026-07-12T03:01:00Z', 'hi');

  const state = buildMemdaHistoryState([orphan, user, answer]);

  assert.deepEqual(state.auditEvents.map((m) => m.uuid), ['u1', 'a1']);
  assert.deepEqual(state.diagnosticEvents.map((m) => m.uuid), ['err1']);
  assert.equal(state.counts.diagnostics, 1);
});

test('attaches completed activity to its display-parent turn without making a branch', () => {
  const user = msg(0, 'user', 'u1', '', '2026-07-12T03:00:00Z', 'hello');
  const activity = msg(1, 'system', 'activity1', '', '2026-07-12T03:00:30Z', 'activity', {
    liveActivity: true,
    metadata: { source: 'memda-completed-turn-activity', ownerMessageUuid: 'u1' },
  });
  const answer = msg(2, 'assistant', 'a1', 'u1', '2026-07-12T03:01:00Z', 'hi');

  const state = buildMemdaHistoryState([user, activity, answer]);

  assert.equal(state.counts.rootBranches, 1);
  assert.deepEqual(state.activeBranchMessages.map((m) => m.uuid), ['u1', 'activity1', 'a1']);
});

test('bridges an unresolved tool-part parent to the preceding conversation row', () => {
  const state = buildMemdaHistoryState([
    msg(0, 'user', 'u1', '', '2026-07-12T03:00:00Z', 'first'),
    msg(1, 'assistant', 'a1', 'tool-part-1', '2026-07-12T03:01:00Z', 'first answer', { displayParentUuid: undefined }),
    msg(2, 'user', 'u2', 'a1', '2026-07-12T03:02:00Z', 'old branch'),
    msg(3, 'assistant', 'a2', 'tool-part-2', '2026-07-12T03:03:00Z', 'old answer', { displayParentUuid: undefined }),
    msg(4, 'user', 'u3', 'a1', '2026-07-12T04:00:00Z', 'new branch'),
    msg(5, 'assistant', 'a3', 'tool-part-3', '2026-07-12T04:01:00Z', 'new answer', { displayParentUuid: undefined }),
  ]);

  assert.deepEqual(state.activeBranchMessages.map((message) => message.uuid), ['u1', 'a1', 'u3', 'a3']);
  assert.equal(state.counts.rootBranches, 1);
});

test('treats an unresolved explicit display parent as a valid older-page boundary', () => {
  const suffix = [
    msg(20, 'user', 'u2', 'a1', '2026-07-12T03:02:00Z', 'older page starts above me'),
    msg(21, 'assistant', 'a2', 'u2', '2026-07-12T03:03:00Z', 'visible answer'),
  ];

  const state = buildMemdaHistoryState(suffix, { hasOlder: true, projectionValid: true });

  assert.equal(state.integrity.valid, true);
  assert.equal(state.integrity.pageBoundaryCount, 1);
  assert.equal(state.integrity.danglingParentCount, 0);
  assert.deepEqual(state.activeBranchMessages.map((message) => message.uuid), ['u2', 'a2']);
});

test('fails complete when an explicit display parent is unresolved after the final page', () => {
  const history = [
    msg(0, 'user', 'u1', '', '2026-07-12T03:00:00Z', 'visible root'),
    msg(1, 'assistant', 'a1', 'u1', '2026-07-12T03:01:00Z', 'visible answer'),
    msg(2, 'user', 'u2', 'missing-parent', '2026-07-12T03:02:00Z', 'detached prompt'),
  ];

  const state = buildMemdaHistoryState(history, { hasOlder: false, projectionValid: true });

  assert.equal(state.integrity.valid, false);
  assert.equal(state.integrity.danglingParentCount, 1);
  assert.equal(state.integrity.reason, 'dangling_display_parent');
  assert.deepEqual(projectHistoryView(state, 'branch').map((message) => message.uuid), ['u1', 'a1', 'u2']);
});

test('fails complete for a cycle instead of selecting a partial head path', () => {
  const history = [
    msg(0, 'user', 'u1', 'a1', '2026-07-12T03:00:00Z', 'cycle one'),
    msg(1, 'assistant', 'a1', 'u1', '2026-07-12T03:01:00Z', 'cycle two'),
  ];

  const state = buildMemdaHistoryState(history, { hasOlder: false, projectionValid: true });

  assert.equal(state.integrity.valid, false);
  assert.equal(state.integrity.cycleCount, 1);
  assert.deepEqual(state.activeBranchMessages.map((message) => message.uuid), ['u1', 'a1']);
});

test('projects audit, branch, and context views independently', () => {
  const state = buildMemdaHistoryState([
    msg(0, 'user', 'u1', '', '2026-07-12T03:00:00Z', 'old'),
    msg(1, 'assistant', 'a1', 'u1', '2026-07-12T03:01:00Z', 'old answer'),
    msg(2, 'user', 'u2', '', '2026-07-12T14:00:00Z', 'new'),
    msg(3, 'assistant', 'a2', 'u2', '2026-07-12T14:01:00Z', 'new answer'),
  ], {
    contextSnapshot: {
      snapshotId: 'ctx-1',
      messages: [{ role: 'system', content: 'summary', metadata: { compactBoundary: true } }],
    },
  });

  assert.equal(projectHistoryView(state, 'audit').length, 4);
  assert.deepEqual(projectHistoryView(state, 'branch').map((m) => m.uuid), ['u2', 'a2']);
  assert.equal(projectHistoryView(state, 'context')[0].content, 'Provider context snapshot');
  assert.equal(projectHistoryView(state, 'context')[0].metadata.contextSnapshot.messages[0].content, 'summary');
});

test('keeps context snapshots in diagnostics instead of the default timeline', () => {
  const snapshot = {
    snapshotId: 'ctx-2',
    contentHash: 'sha256-context',
    messages: [{ role: 'system', content: 'private provider context' }],
  };
  const contextRecord = msg(1, 'system', 'ctx-row', '', '2026-07-12T03:00:30Z', 'Provider context snapshot', {
    metadata: { contextSnapshot: snapshot },
  });
  const state = buildMemdaHistoryState([
    msg(0, 'user', 'u1', '', '2026-07-12T03:00:00Z', 'hello'),
    contextRecord,
    msg(2, 'assistant', 'a1', 'u1', '2026-07-12T03:01:00Z', 'hi'),
  ], { contextSnapshot: snapshot });

  assert.deepEqual(state.auditEvents.map((message) => message.uuid), ['u1', 'a1']);
  assert.deepEqual(state.activeBranchMessages.map((message) => message.uuid), ['u1', 'a1']);
  assert.deepEqual(state.diagnosticEvents.map((message) => message.uuid), ['ctx-row']);
  assert.equal(state.contextMessages.length, 1);
  assert.equal(state.contextMessages[0].metadata.contextSnapshot.snapshotId, 'ctx-2');
  assert.notEqual(state.contextMessages[0].content, 'private provider context');
});

test('chooses explicit context policies for root, nested, and fresh edits', () => {
  assert.equal(contextPolicyForEdit({ parentUuid: '', freshContext: false }), 'inherit_session_checkpoint');
  assert.equal(contextPolicyForEdit({ parentUuid: 'a1', freshContext: false }), 'inherit_parent_context');
  assert.equal(contextPolicyForEdit({ parentUuid: 'a1', freshContext: true }), 'fresh_context');
});

test('projects durable compaction parts as inspectable audit boundaries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-history-integrity-'));
  const file = path.join(dir, 'session.jsonl');
  try {
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-07-12T00:00:00Z', message: { role: 'user', content: 'work' } }),
      JSON.stringify({
        type: 'memda_part',
        uuid: 'compact1',
        partType: 'compaction',
        timestamp: '2026-07-12T00:01:00Z',
        data: { generation: 4, source_generation: 3, tokens_before: 106000, tokens_after: 16000, summary: 'Kept the approved design.' },
      }),
    ].join('\n') + '\n');
    const history = readMemdaCtmHistory(file);
    const boundary = history.find((message) => message.metadata && message.metadata.compactBoundary);
    assert.ok(boundary);
    assert.equal(boundary.metadata.compactionGeneration, 4);
    assert.match(boundary.content, /106,000.*16,000/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('projects durable context snapshots for exact post-reload inspection', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-context-snapshot-history-'));
  const file = path.join(dir, 'session.jsonl');
  try {
    fs.writeFileSync(file, JSON.stringify({
      type: 'memda_part',
      partType: 'context_snapshot',
      timestamp: '2026-07-12T00:01:00Z',
      data: {
        snapshotId: 'ctx_exact',
        contentHash: 'sha256-exact',
        messages: [{ role: 'user', content: 'exact provider input' }],
      },
    }) + '\n');
    const history = readMemdaCtmHistory(file);
    const record = history.find((message) => message.metadata && message.metadata.contextSnapshot);
    assert.ok(record);
    assert.equal(record.metadata.contextSnapshot.snapshotId, 'ctx_exact');
    assert.equal(record.metadata.contextSnapshot.messages[0].content, 'exact provider input');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
