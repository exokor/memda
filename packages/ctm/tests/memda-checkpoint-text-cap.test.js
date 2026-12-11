'use strict';

// The MEMDA DELTA CHECKPOINT (`_serializeMemdaCheckpoint` in lib/memda-ctm-history.js) can be
// dominated by copies of a pathological multi-MB message .content (a runtime-diagnostic reason
// that embedded a whole file/tool payload). This suite proves: (1) the cap bounds the
// checkpoint's serialized size
// regardless of how large an individual retained message's text is, (2) the flag OFF reproduces
// the unbounded bloat (proving the cap is what shrinks it), (3) fold correctness (uuids,
// parent links, turn boundaries, permission-card mutation-after-resume) is unaffected for normal
// messages, and (4) the DB-committed row content for the delta that PRODUCES a big message is
// still the full, untruncated text — only the checkpoint's resumability COPY is capped.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const MODULE_PATH = require.resolve('../lib/memda-ctm-history');

function loadModule(envOverrides = {}) {
  delete require.cache[MODULE_PATH];
  const previous = {};
  for (const [key, value] of Object.entries(envOverrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const mod = require(MODULE_PATH);
  const restore = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete require.cache[MODULE_PATH];
  };
  return { mod, restore };
}

function jsonl(lines) {
  return Buffer.from(lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');
}

// 64+ messages, each carrying a multi-MB `content`, mirroring the shape of a runtime-diagnostic
// message that embedded huge tool-output text.
function bigMessageLines(count, sizeBytes) {
  const big = 'X'.repeat(sizeBytes);
  const lines = [];
  for (let i = 0; i < count; i += 1) {
    const uuid = `big-${i}`;
    const parentUuid = i === 0 ? null : `big-${i - 1}`;
    lines.push(i % 2 === 0
      ? { type: 'user', uuid, parentUuid, timestamp: 1700000000000 + i, content: big }
      : { type: 'assistant', uuid, parentUuid, timestamp: 1700000000000 + i, content: big });
  }
  return lines;
}

test('caps oversized recentMessages content in the persisted checkpoint (flag default ON)', () => {
  const { mod, restore } = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: undefined });
  try {
    const lines = bigMessageLines(70, 1_000_000); // 70 messages x ~1MB each
    const chunk = jsonl(lines);
    const folded = mod.foldMemdaIncrementalDelta(mod.createMemdaDeltaCheckpoint(), chunk, { consumedBytes: chunk.length });
    const checkpoint = folded.checkpoint;

    const recentMessages = checkpoint.fold.recentMessages;
    assert.ok(recentMessages.length > 0, 'recentMessages retained');
    assert.ok(recentMessages.length <= 64, 'never retains more than MEMDA_DELTA_RECENT_MESSAGES');

    const serializedSize = JSON.stringify(checkpoint).length;
    // Uncapped this would be ~64 x 1MB =~ 64MB+. Bounded: 64 x (64KB cap + small overhead).
    const upperBound = 64 * (65536 + 4096);
    assert.ok(
      serializedSize < upperBound,
      `serialized checkpoint should be bounded (< ${upperBound} bytes), got ${serializedSize}`,
    );
    assert.ok(serializedSize < 10 * 1024 * 1024, 'serialized checkpoint must not be tens of MB');

    // Every retained message that had oversized content must be marked truncated, and its
    // content must actually be capped (not silently identical to the 1MB source).
    const truncated = recentMessages.filter((m) => m.metadata && m.metadata.checkpointTextTruncated === true);
    assert.ok(truncated.length > 0, 'at least one retained message was truncated');
    for (const m of truncated) {
      assert.ok(m.content.length < 1_000_000, 'truncated content is smaller than the 1MB source');
      assert.ok(m.content.includes('[checkpoint-truncated]'), 'truncation is marked in the text itself');
    }
  } finally {
    restore();
  }
});

test('the complete resumable checkpoint stays below the cutover store envelope', () => {
  const { mod, restore } = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: undefined });
  try {
    // This checkpoint is not dominated by one huge message. It combines
    // many ordinary retained messages with the full ancestry window.
    const lines = bigMessageLines(4096, 14_000);
    for (let index = 0; index < lines.length; index += 1) {
      lines[index].uuid = `message-${String(index).padStart(36, '0')}`;
      lines[index].parentUuid = index === 0
        ? null
        : `message-${String(index - 1).padStart(36, '0')}`;
    }
    const chunk = jsonl(lines);
    const folded = mod.foldMemdaIncrementalDelta(
      mod.createMemdaDeltaCheckpoint(),
      chunk,
      { consumedBytes: chunk.length },
    );
    assert.ok(
      Buffer.byteLength(JSON.stringify(folded.checkpoint), 'utf8') < 1024 * 1024,
      'all checkpoint fields together must fit the durable 1 MiB cutover envelope',
    );

    const continuation = jsonl([
      {
        type: 'user',
        uuid: 'resume-user',
        parentUuid: `message-${String(4095).padStart(36, '0')}`,
        timestamp: 1_700_000_001_000,
        content: 'continue after compacted checkpoint',
      },
      {
        type: 'assistant',
        uuid: 'resume-assistant',
        parentUuid: 'resume-user',
        timestamp: 1_700_000_001_100,
        content: 'continued',
      },
    ]);
    const resumed = mod.foldMemdaIncrementalDelta(
      folded.checkpoint,
      continuation,
      { consumedBytes: chunk.length + continuation.length },
    );
    const assistant = resumed.messages.find((message) => message.uuid === 'resume-assistant');
    assert.ok(assistant, 'new rows still project after checkpoint compaction');
    assert.equal(assistant.displayParentUuid, 'resume-user');
  } finally {
    restore();
  }
});

test('flag OFF reproduces the unbounded checkpoint bloat (proves the cap is what shrinks it)', () => {
  // The cap flag is read lazily at fold time (lib/memda-checkpoint-caps.js), so each module
  // must be USED while its env override is active — fold under one flag state before
  // switching the env to the other.
  const lines = bigMessageLines(70, 1_000_000);

  const capped = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: undefined });
  let cappedSize;
  try {
    const chunkA = jsonl(lines);
    const foldedCapped = capped.mod.foldMemdaIncrementalDelta(
      capped.mod.createMemdaDeltaCheckpoint(), chunkA, { consumedBytes: chunkA.length },
    );
    cappedSize = JSON.stringify(foldedCapped.checkpoint).length;
  } finally {
    capped.restore();
  }

  const uncapped = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: '0' });
  try {
    const chunkB = jsonl(lines);
    const foldedUncapped = uncapped.mod.foldMemdaIncrementalDelta(
      uncapped.mod.createMemdaDeltaCheckpoint(), chunkB, { consumedBytes: chunkB.length },
    );
    const uncappedSize = JSON.stringify(foldedUncapped.checkpoint).length;

    assert.ok(uncappedSize > 40 * 1024 * 1024, `flag-off checkpoint should reproduce today's bloat (>40MB), got ${uncappedSize}`);
    assert.ok(cappedSize < uncappedSize / 5, `capped (${cappedSize}) should be far smaller than uncapped (${uncappedSize})`);
    for (const m of foldedUncapped.checkpoint.fold.recentMessages) {
      assert.equal(m.metadata && m.metadata.checkpointTextTruncated, undefined, 'flag off never marks truncation');
    }
  } finally {
    uncapped.restore();
  }
});

test('flag ON is byte-identical to flag OFF for normal (small-text) messages', () => {
  const capped = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: undefined });
  const uncapped = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: '0' });
  try {
    const lines = [
      { type: 'user', uuid: 'u1', parentUuid: null, timestamp: 1700000000000, content: 'hello there' },
      { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: 1700000000100, content: 'hi! how can I help' },
      { type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: 1700000000200, content: 'run the tests' },
      { type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: 1700000000300, content: 'tests are passing' },
    ];
    const chunkA = jsonl(lines);
    const chunkB = jsonl(lines);
    const foldedCapped = capped.mod.foldMemdaIncrementalDelta(capped.mod.createMemdaDeltaCheckpoint(), chunkA, { consumedBytes: chunkA.length });
    const foldedUncapped = uncapped.mod.foldMemdaIncrementalDelta(uncapped.mod.createMemdaDeltaCheckpoint(), chunkB, { consumedBytes: chunkB.length });
    assert.deepEqual(foldedCapped.checkpoint.fold.recentMessages, foldedUncapped.checkpoint.fold.recentMessages);
    assert.deepEqual(foldedCapped.messages, foldedUncapped.messages);
  } finally {
    capped.restore();
    uncapped.restore();
  }
});

test('fold correctness across a resume: uuids, parent links and turn boundaries survive serialize -> rehydrate -> continue', () => {
  const { mod, restore } = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: undefined });
  try {
    // First delta: a user prompt + assistant reply (small text, well under the cap).
    const firstLines = [
      { type: 'user', uuid: 'u1', parentUuid: null, timestamp: 1700000000000, content: 'investigate the bug' },
      { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: 1700000000100, content: 'looking into it now' },
    ];
    const chunk1 = jsonl(firstLines);
    const folded1 = mod.foldMemdaIncrementalDelta(mod.createMemdaDeltaCheckpoint(), chunk1, { consumedBytes: chunk1.length });

    // Second delta resumes from folded1.checkpoint (simulating the next incremental-import op
    // after this checkpoint was persisted to conversation_sources.continuation and reloaded).
    const secondLines = [
      { type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: 1700000000200, content: 'found the root cause' },
      { type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: 1700000000300, content: 'fixed it, tests are green' },
    ];
    const chunk2 = jsonl(secondLines);
    const folded2 = mod.foldMemdaIncrementalDelta(folded1.checkpoint, chunk2, { consumedBytes: chunk1.length + chunk2.length });

    const byUuid = new Map(folded2.checkpoint.fold.recentMessages.map((m) => [m.uuid, m]));
    assert.equal(byUuid.get('u1').content, 'investigate the bug');
    assert.equal(byUuid.get('a1').content, 'looking into it now');
    assert.equal(byUuid.get('u2').content, 'found the root cause');
    assert.equal(byUuid.get('a2').content, 'fixed it, tests are green');

    const parentLinks = new Map(folded2.checkpoint.fold.parentLinks);
    assert.equal(parentLinks.get('a1'), 'u1');
    assert.equal(parentLinks.get('u2'), 'a1');
    assert.equal(parentLinks.get('a2'), 'u2');

    // The delta-2 projection (what would be committed to session_message_rows) must still
    // resolve display parents correctly across the resume boundary.
    const a2 = folded2.messages.find((m) => m.uuid === 'a2');
    assert.ok(a2, 'a2 present in delta-2 projection');
    assert.equal(a2.displayParentUuid, 'u2');
  } finally {
    restore();
  }
});

test('permission-card content is exempt from capping and survives resolution after a resume (correctness-critical)', () => {
  const { mod, restore } = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: undefined });
  try {
    const hugeCommand = 'echo '.padEnd(200_000, 'Y'); // command well over the 64KB cap
    const firstLines = [
      { type: 'user', uuid: 'u1', parentUuid: null, timestamp: 1700000000000, content: 'run this script' },
      {
        type: 'memda_part', partType: 'permission_request', uuid: 'perm-req-1', parentUuid: 'u1',
        timestamp: 1700000000100,
        data: { permId: 'perm-1', tool: 'bash', command: hugeCommand, reason: 'Requires approval' },
      },
    ];
    const chunk1 = jsonl(firstLines);
    const folded1 = mod.foldMemdaIncrementalDelta(mod.createMemdaDeltaCheckpoint(), chunk1, { consumedBytes: chunk1.length });

    // The pending permission card must retain its FULL command in the checkpoint (both in
    // recentMessages and the dedicated pendingCommit permissionCards list) — it is exempt from
    // capping because it gets mutated in place (status flip) and re-committed on resolution.
    const cardInRecent = folded1.checkpoint.fold.recentMessages.find((m) => m.uuid === 'perm-req-1');
    assert.ok(cardInRecent, 'permission card retained in recentMessages');
    assert.ok(cardInRecent.content.includes(hugeCommand), 'permission card content NOT truncated');
    assert.equal(cardInRecent.metadata && cardInRecent.metadata.checkpointTextTruncated, undefined);

    // Resume from the checkpoint and resolve the permission in the NEXT delta.
    const secondLines = [
      { type: 'memda_part', partType: 'permission_resolved', uuid: 'perm-res-1', parentUuid: 'perm-req-1', timestamp: 1700000000200, data: { permId: 'perm-1', decision: 'allow' } },
    ];
    const chunk2 = jsonl(secondLines);
    const folded2 = mod.foldMemdaIncrementalDelta(folded1.checkpoint, chunk2, { consumedBytes: chunk1.length + chunk2.length });

    // The permission message re-emitted as `changed` (because its status mutated) must still
    // carry the FULL command — proving the exemption prevented a truncated re-commit from
    // silently overwriting the already-committed full-content row.
    const resolvedCard = folded2.messages.find((m) => m.uuid === 'perm-req-1');
    assert.ok(resolvedCard, 'resolved permission card re-emitted as changed');
    // memdaHistoryForReview projects `content` -> `text` (the shape committed to session_message_rows).
    assert.ok(resolvedCard.text.includes(hugeCommand), 'resolved permission card content still full, not truncated');
    assert.equal(resolvedCard.metadata.permission.status, 'resolved');
  } finally {
    restore();
  }
});

test('committed ROW content for the delta that PRODUCES a big message is full text, not the capped checkpoint copy', () => {
  const { mod, restore } = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: undefined });
  try {
    const huge = 'Z'.repeat(500_000); // 500KB, well over the 64KB cap
    const lines = [
      { type: 'user', uuid: 'u1', parentUuid: null, timestamp: 1700000000000, content: 'dump the file' },
      { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: 1700000000100, content: huge },
    ];
    const chunk = jsonl(lines);
    const folded = mod.foldMemdaIncrementalDelta(mod.createMemdaDeltaCheckpoint(), chunk, { consumedBytes: chunk.length });

    // `folded.messages` is what api-prompts.js turns into mutations for commitProviderAppend
    // (messagesToMutations(delta.messages, ...)) — i.e. the actual DB row content path.
    // memdaHistoryForReview projects `content` -> `text` (the shape committed to session_message_rows).
    const committedA1 = folded.messages.find((m) => m.uuid === 'a1');
    assert.ok(committedA1, 'a1 present in the committed-row projection');
    assert.equal(committedA1.text.length, huge.length, 'committed row content is the FULL text, not capped');
    assert.equal(committedA1.text, huge);

    // Meanwhile the checkpoint's OWN retained copy (used only for future resume dedup) IS capped.
    const checkpointA1 = folded.checkpoint.fold.recentMessages.find((m) => m.uuid === 'a1');
    assert.ok(checkpointA1.content.length < huge.length, 'checkpoint copy is capped');
    assert.equal(checkpointA1.metadata && checkpointA1.metadata.checkpointTextTruncated, true);
  } finally {
    restore();
  }
});

// Retained activity-log messages can carry a large top-level `toolCalls` array (and
// context_snapshot rows carry large data under metadata.contextSnapshot) — fields the
// content/text cap never touched. A few such retained messages alone can exceed the durable
// checkpoint envelope → checkpoint_too_large_stuck.
// The cap must bound EVERY oversized field of a retained checkpoint copy, whatever its name.
test('caps oversized non-text fields (toolCalls, giant metadata) in the checkpoint copy', () => {
  const { capCheckpointMessage } = require('../lib/memda-checkpoint-caps');
  const capBytes = 64 * 1024;
  const message = {
    role: 'system',
    content: 'Memda activity log for this prompt.',
    uuid: 'memda-completed-turn-x-5',
    toolCalls: Array.from({ length: 600 }, (_, i) => ({ name: 'run_shell', output: 'y'.repeat(1000), id: `t-${i}` })),
    metadata: { source: 'memda', contextSnapshot: { blob: 'z'.repeat(200 * 1024) }, turnSegments: [{ text: 'ok' }] },
  };
  const before = JSON.stringify(message).length;
  assert.ok(before > 500 * 1024, `fixture must be pathologically large, got ${before}`);

  const capped = capCheckpointMessage(message, capBytes);
  const after = JSON.stringify(capped).length;
  assert.ok(after < 2 * capBytes, `capped message must be bounded, got ${after}`);
  assert.equal(capped.metadata.checkpointTextTruncated, true);
  // identity fields survive untouched
  assert.equal(capped.uuid, 'memda-completed-turn-x-5');
  assert.equal(capped.role, 'system');
  // small metadata survives
  assert.deepEqual(capped.metadata.turnSegments, [{ text: 'ok' }]);
});

// A second, independent livelock cause: `fold.recentMessages` was
// bounded above; `fold.pendingToolCalls` (rehydrated the same way by `_memdaCheckpointFold`) was
// not. A `tool_result` whose turn never closed
// inside the current read window could produce an oversized next checkpoint —
// `checkpoint_too_large` -> `checkpoint_too_large_stuck`, permanent once the cap correctly
// stopped growth from re-arming the retry.
test('caps an oversized pendingToolCalls output in the persisted checkpoint when the turn does not close in-chunk (write side)', () => {
  const { mod, restore } = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: undefined });
  try {
    const hugeResult = 'R'.repeat(1_500_000); // 1.5 MiB — well over the 64KB per-field cap
    const lines = [
      { type: 'user', uuid: 'u1', parentUuid: null, timestamp: 1700000000000, content: 'dump the giant file' },
      { type: 'memda_part', partType: 'tool_call', uuid: 'tc-open', parentUuid: 'u1', timestamp: 1700000000100, data: { id: 'tc1', name: 'read_file' } },
      { type: 'memda_part', partType: 'tool_result', uuid: 'tc-close', parentUuid: 'tc-open', timestamp: 1700000000200, data: { id: 'tc1', result: hugeResult } },
      // No closing assistant/turn-boundary entry in this chunk — the tool call stays PENDING
      // because its turn boundary lies beyond the current read window.
    ];
    const chunk = jsonl(lines);
    const folded = mod.foldMemdaIncrementalDelta(mod.createMemdaDeltaCheckpoint(), chunk, { consumedBytes: chunk.length });
    const checkpoint = folded.checkpoint;

    const serializedSize = Buffer.byteLength(JSON.stringify(checkpoint), 'utf8');
    assert.ok(
      serializedSize < 1024 * 1024,
      `checkpoint with a pending giant tool result must stay under the 1 MiB durable envelope, got ${serializedSize}`,
    );

    const pendingToolCalls = checkpoint.fold.pendingToolCalls;
    assert.ok(Array.isArray(pendingToolCalls) && pendingToolCalls.length > 0, 'pending tool call retained');
    const call = pendingToolCalls.find((c) => c.id === 'tc1');
    assert.ok(call, 'pending tool call tc1 present in the checkpoint');
    assert.equal(call.outputTruncated, true, 'pending tool call carries the truncation marker');
    assert.ok(
      Buffer.byteLength(JSON.stringify(call.output) || '', 'utf8') < hugeResult.length,
      'output capped, not carried verbatim',
    );
  } finally {
    restore();
  }
});

test('a capped pending tool call rehydrates and closes into a committed row carrying the capped output + marker (accepted trade-off)', () => {
  const { mod, restore } = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: undefined });
  try {
    const hugeResult = 'R'.repeat(1_500_000);
    const firstLines = [
      { type: 'user', uuid: 'u1', parentUuid: null, timestamp: 1700000000000, content: 'dump the giant file' },
      { type: 'memda_part', partType: 'tool_call', uuid: 'tc-open', parentUuid: 'u1', timestamp: 1700000000100, data: { id: 'tc1', name: 'read_file' } },
      { type: 'memda_part', partType: 'tool_result', uuid: 'tc-close', parentUuid: 'tc-open', timestamp: 1700000000200, data: { id: 'tc1', result: hugeResult } },
    ];
    const chunk1 = jsonl(firstLines);
    const folded1 = mod.foldMemdaIncrementalDelta(mod.createMemdaDeltaCheckpoint(), chunk1, { consumedBytes: chunk1.length });
    assert.ok(
      Buffer.byteLength(JSON.stringify(folded1.checkpoint), 'utf8') < 1024 * 1024,
      'first-pass checkpoint (turn still open) must fit the 1 MiB envelope',
    );

    // Resume from the persisted checkpoint; the closing chunk arrives a "pass" later —
    // the migrator must not throw checkpoint_too_large on either pass.
    const secondLines = [
      { type: 'assistant', uuid: 'a1', parentUuid: 'tc-close', timestamp: 1700000000300, content: 'done reading the file' },
    ];
    const chunk2 = jsonl(secondLines);
    const folded2 = mod.foldMemdaIncrementalDelta(folded1.checkpoint, chunk2, { consumedBytes: chunk1.length + chunk2.length });

    const a1 = folded2.messages.find((m) => m.uuid === 'a1');
    assert.ok(a1, 'assistant a1 committed after the closing chunk');
    const committedCall = (a1.toolCalls || []).find((c) => c.id === 'tc1');
    assert.ok(committedCall, 'committed row carries the tool call that was pending across the resume');
    assert.equal(
      committedCall.outputTruncated, true,
      'committed row carries the truncation marker — accepted trade-off: a result that straddled ' +
      'a checkpoint boundary is committed capped, not full-text (see capPendingFoldEntry comment)',
    );
    assert.ok(
      Buffer.byteLength(JSON.stringify(committedCall.output) || '', 'utf8') < hugeResult.length,
      'committed output capped, not the original bytes',
    );
  } finally {
    restore();
  }
});
