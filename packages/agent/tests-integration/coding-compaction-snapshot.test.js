'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  CompactionService,
  remapTailStartId,
  isStructuredCompactionSummary,
} = require('../coding/compaction-service');
const { SnapshotService, inferPatchPaths } = require('../coding/snapshot-service');
const { SideGitSnapshotStore } = require('../coding/side-git-snapshot');
const { exportSession, _readMemdaTranscriptMetadata } = require('../tools/session-sharing');

function structuredSummary(action) {
  return [
    '<compaction-summary>',
    '  <session-intent>Continue the current coding task.</session-intent>',
    `  <action-sequence>${action}</action-sequence>`,
    '  <artifact-trail>No durable artifacts recorded.</artifact-trail>',
    '  <breadcrumbs>Use the retained raw tail for exact instructions.</breadcrumbs>',
    '  <open-questions>None.</open-questions>',
    '</compaction-summary>',
  ].join('\n');
}

test('CompactionService preserves recent tail and summarizes older messages', async () => {
  const messages = [];
  for (let i = 0; i < 6; i++) {
    messages.push({ role: 'user', id: `u${i}`, content: `request ${i}` });
    messages.push({ role: 'assistant', id: `a${i}`, content: `answer ${i}` });
  }
  const provider = {
    async chat() {
      return { content: structuredSummary('preserved decisions and pending work') };
    },
  };
  const service = new CompactionService({ contextWindow: 200000, provider, model: 'deepseek-v4-pro', tailTokenBudget: 1, keepRecentUserTurns: 2 });
  const selected = service.selectTail(messages);

  assert.equal(selected.tailStartId, 'u4');
  assert.deepEqual(selected.tail.map((msg) => msg.id), ['u4', 'a4', 'u5', 'a5']);

  const result = await service.compact(messages, {
    reason: 'manual',
    sessionId: 's1',
    cwd: '/tmp/repo',
    generation: 3,
    sourceSnapshotId: 'ctx_source',
    sourceHash: 'abc123',
  });
  assert.equal(result.compacted, true);
  assert.equal(result.tailStartId, 'u4');
  assert.match(result.messages[0].content, /Earlier Memda context was compacted/);
  assert.match(result.messages[1].content, /preserved decisions/);
  assert.deepEqual(result.metadata.tail_message_ids, ['u4', 'a4', 'u5', 'a5']);
  assert.equal(result.metadata.source_generation, undefined, 'preparation cannot trust or stamp caller source identity');
  assert.equal(result.metadata.generation, undefined, 'generation belongs to the transactional commit');
  assert.equal(result.metadata.source_snapshot_id, undefined);
  assert.equal(result.metadata.source_hash, undefined);
});

test('CompactionService can summarize and continue without raw tail messages', async () => {
  const messages = [
    { role: 'user', id: 'u0', content: 'inspect the repo' },
    { role: 'assistant', id: 'a0', content: [{ type: 'tool_use', id: 't1', name: 'grep_files', input: { pattern: 'foo' } }] },
    { role: 'user', id: 'u1', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'large output '.repeat(500) }] },
  ];
  const provider = {
    async chat(request) {
      assert.match(request.messages[0].content, /large output/);
      return { content: structuredSummary('found foo in src/app.js; next step is edit_file') };
    },
  };
  const service = new CompactionService({ contextWindow: 200000, provider, model: 'fake', tailTokenBudget: 1, keepRecentUserTurns: 0 });
  const result = await service.compact(messages, {
    reason: 'manual',
    sessionId: 's1',
    cwd: '/tmp/repo',
    tailMode: 'continue',
  });

  assert.equal(result.compacted, true);
  // Feedback pinning: the human instruction "inspect the repo" is preserved VERBATIM
  // between the summary and the continuation prompt, so a compaction can't blur it away.
  assert.deepEqual(result.messages.map((msg) => msg.role), ['user', 'assistant', 'user', 'user']);
  assert.match(result.messages[1].content, /found foo/);
  assert.match(result.messages[2].content, /inspect the repo/);
  assert.match(result.messages[3].content, /Context was compacted\. Continue the current task/);
  assert.equal(result.metadata.tail_mode, 'continue');
  assert.equal(result.metadata.pinned_user_turn_count, 1);
});

test('compaction pins the user feedback verbatim from the summarized head (preserve mode)', async () => {
  // The specific correction must survive a compaction intact — not get blurred into
  // generic summary prose. Build a head big enough to be summarized away, with a
  // pointed user correction in it, then assert the exact words come through.
  const messages = [];
  for (let i = 0; i < 5; i++) {
    messages.push({ role: 'user', id: `u${i}`, content: `older request ${i}` });
    messages.push({ role: 'assistant', id: `a${i}`, content: [{ type: 'tool_use', id: `t${i}`, name: 'read_file', input: { path: `f${i}` } }] });
    messages.push({ role: 'user', id: `r${i}`, content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'x'.repeat(400) }] });
  }
  messages.push({ role: 'user', id: 'fb', content: 'the banner image is cropped — increase its height to fix it' });
  messages.push({ role: 'assistant', id: 'aLast', content: 'On it.' });

  const provider = { async chat() { return { content: structuredSummary('summary: did some reads') }; } };
  const service = new CompactionService({ contextWindow: 200000, provider, model: 'fake', tailTokenBudget: 1, keepRecentUserTurns: 0 });
  const result = await service.compact(messages, { reason: 'manual', sessionId: 's-fb', cwd: '/tmp/repo', tailMode: 'preserve' });

  assert.equal(result.compacted, true);
  const joined = result.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
  assert.match(joined, /the banner image is cropped — increase its height/);
  assert.ok(result.metadata.pinned_user_turn_count >= 1, 'records pinned user turns');
  // Tool-result containers are NOT pinned (they are not human instructions).
  assert.ok(!/x{400}/.test(joined), 'does not re-inject pruned tool output as a pinned turn');
});

test('compaction preserves the live implementation and approval sequence verbatim', async () => {
  const rootInstruction = 'Implement option C faithfully, test it well, then commit the change.';
  const approval = 'approve the Chrome screenshot (Option 1)';
  const summarizedInputs = [];
  const provider = {
    async chat(request) {
      summarizedInputs.push(request.messages[0].content);
      return {
        content: [
          '<compaction-summary>',
          '  <session-intent>Remove stale historical setup chatter.</session-intent>',
          '  <action-sequence>Repository discovery completed.</action-sequence>',
          '  <artifact-trail>No current-turn artifacts were summarized.</artifact-trail>',
          '  <breadcrumbs>Continue from the retained raw turns.</breadcrumbs>',
          '  <open-questions>None.</open-questions>',
          '</compaction-summary>',
        ].join('\n'),
      };
    },
  };
  const messages = [
    { role: 'user', id: 'old-u', content: 'Old setup discussion. ' + 'x'.repeat(2000) },
    { role: 'assistant', id: 'old-a', content: 'Old setup answer. ' + 'y'.repeat(2000) },
    { role: 'user', id: 'root', content: rootInstruction },
    { role: 'assistant', id: 'work', content: 'Implemented the renderer and tests; screenshot verification remains.' },
    { role: 'user', id: 'continue', content: 'continue' },
    { role: 'assistant', id: 'option', content: 'I can capture the Chrome screenshot using Option 1.' },
    { role: 'user', id: 'approval', content: approval },
  ];
  const service = new CompactionService({ contextWindow: 200000, provider,
    model: 'fake',
    tailTokenBudget: 1,
    keepRecentUserTurns: 3,
  });

  const result = await service.compact(messages, { reason: 'manual', sessionId: 's-sequence', cwd: '/repo' });
  const text = result.messages.map((message) => (
    typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
  )).join('\n');

  assert.equal(result.metadata.tail_mode, 'preserve');
  assert.deepEqual(result.metadata.tail_message_ids, ['root', 'work', 'continue', 'option', 'approval']);
  assert.equal(text.split(rootInstruction).length - 1, 1);
  assert.equal(text.split(approval).length - 1, 1);
  assert.equal(result.messages.at(-1).id, 'approval', 'the real incoming user turn remains last');
  assert.doesNotMatch(text, /Continue the Memda coding task from the compaction summary/);
  assert.equal(summarizedInputs.length, 1);
  assert.doesNotMatch(summarizedInputs[0], /Proposal C|approve the Chrome screenshot/);
});

test('malformed provider compaction output is replaced with a complete deterministic summary', async () => {
  const service = new CompactionService({ contextWindow: 200000, provider: { async chat() { return { content: '<compaction-summary><session-intent>truncated' }; } },
    model: 'fake',
    tailTokenBudget: 1,
    keepRecentUserTurns: 1,
  });
  const messages = [
    { role: 'user', id: 'root', content: 'Implement the renderer and run /tl-commit.' },
    { role: 'assistant', id: 'work', content: 'Changed message-renderer.js.' },
    { role: 'user', id: 'latest', content: 'continue' },
  ];

  const result = await service.compact(messages, { reason: 'manual', sessionId: 's-malformed', cwd: '/repo' });

  assert.equal(isStructuredCompactionSummary(result.summary), true);
  for (const section of ['session-intent', 'action-sequence', 'artifact-trail', 'breadcrumbs', 'open-questions']) {
    assert.match(result.summary, new RegExp(`<${section}>[^<]+<\\/${section}>`, 'i'));
  }
  assert.doesNotMatch(result.summary, /<session-intent>truncated/);
});

test('compaction tail remaps safely when a session is forked', () => {
  const compaction = {
    tail_start_id: 'u4',
    tail_message_ids: ['u4', 'a4', 'u5', 'a5'],
  };

  assert.equal(remapTailStartId(compaction, { u4: 'fork-u4' }, [{ id: 'fork-u4' }]), 'fork-u4');
  assert.equal(remapTailStartId(compaction, {}, [{ id: 'u4' }]), 'u4');
  assert.equal(remapTailStartId(compaction, {}, [{ id: 'fork-first' }]), 'fork-first');
});

test('SnapshotService captures mutation boundaries and reverts to pre-step state', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-snapshot-service-'));
  try {
    const filePath = path.join(tmpDir, 'note.txt');
    fs.writeFileSync(filePath, 'original\n', 'utf8');
    const service = new SnapshotService({ cwd: tmpDir, sideGitSnapshot: false, now: () => '2026-04-29T10:00:00.000Z' });

    const boundary = await service.captureStepStart({ sessionId: 's1', cwd: tmpDir, messageId: 'm1' });
    await service.captureToolInput({ toolName: 'write_file', input: { file_path: 'note.txt' }, cwd: tmpDir });
    fs.writeFileSync(filePath, 'changed\n', 'utf8');

    const finish = await service.captureStepFinish({ sessionId: 's1', cwd: tmpDir, messageId: 'm1' });
    assert.equal(finish.boundaryId, boundary.boundaryId);
    assert.equal(finish.files[0], filePath);
    assert.ok(finish.totalAdditions >= 1);

    const reverted = await service.revertToBoundary(boundary.boundaryId);
    assert.deepEqual(reverted.restoredFiles, [filePath]);
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'original\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SnapshotService records side-git snapshots for durable rollback metadata', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-side-git-snapshot-'));
  try {
    const filePath = path.join(tmpDir, 'note.txt');
    fs.writeFileSync(filePath, 'original\n', 'utf8');
    const sideGitSnapshot = new SideGitSnapshotStore({
      snapshotsDir: path.join(tmpDir, '.memda-side-git'),
      now: () => '2026-04-29T10:00:00.000Z',
    });
    const service = new SnapshotService({
      cwd: tmpDir,
      sideGitSnapshot,
      now: () => '2026-04-29T10:00:00.000Z',
    });

    const boundary = await service.captureStepStart({ sessionId: 's1', cwd: tmpDir, messageId: 'm1' });
    const preMutation = await service.captureToolInput({ toolName: 'write_file', input: { file_path: 'note.txt' }, cwd: tmpDir });
    assert.equal(preMutation.sideGit.kind, 'side_git');
    assert.match(preMutation.sideGit.commit, /^[0-9a-f]{40}$/);

    fs.writeFileSync(filePath, 'changed\n', 'utf8');
    const reverted = await service.revertToBoundary(boundary.boundaryId);
    assert.equal(reverted.sideGit.kind, 'side_git');
    assert.deepEqual(reverted.sideGit.restoredFiles, [filePath]);
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'original\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SnapshotService infers apply_patch file boundaries', () => {
  const files = inferPatchPaths([
    '*** Begin Patch',
    '*** Update File: src/a.js',
    '@@',
    '-old',
    '+new',
    '*** Add File: docs/b.md',
    '+hello',
    '*** End Patch',
  ].join('\n'), '/repo');

  assert.deepEqual(files, ['/repo/src/a.js', '/repo/docs/b.md']);
});

test('session sharing exports Memda compaction and snapshot transcript metadata', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-session-share-'));
  const previous = process.env.MEMDA_SESSIONS_DIR;
  process.env.MEMDA_SESSIONS_DIR = tmpDir;
  try {
    const jsonl = path.join(tmpDir, 's-share.jsonl');
    fs.writeFileSync(jsonl, [
      JSON.stringify({ type: 'memda_part', uuid: 'p1', partType: 'compaction', timestamp: 't1', data: { tail_start_id: 'm2' } }),
      JSON.stringify({ type: 'memda_part', uuid: 'p2', partType: 'snapshot', timestamp: 't2', data: { files: ['a.js'] } }),
      '',
    ].join('\n'), 'utf8');

    const metadata = _readMemdaTranscriptMetadata('s-share');
    assert.equal(metadata.compactions.length, 1);
    assert.equal(metadata.snapshots.length, 1);

    const fakeDb = { prepare: () => ({ get: () => null, all: () => [] }) };
    const exported = exportSession('s-share', { getDb: () => fakeDb, setKv: () => {} });
    assert.equal(exported.parts.length, 2);
    assert.equal(exported.compactions[0].data.tail_start_id, 'm2');
    assert.equal(exported.snapshots[0].data.files[0], 'a.js');
  } finally {
    if (previous == null) delete process.env.MEMDA_SESSIONS_DIR;
    else process.env.MEMDA_SESSIONS_DIR = previous;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
