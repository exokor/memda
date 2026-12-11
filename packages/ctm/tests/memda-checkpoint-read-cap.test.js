'use strict';

// Continuation copy-reduction follow-up: the SHIPPED write-cap
// (`_capCheckpointMessage` / `_serializeMemdaCheckpoint`, memda-checkpoint-text-cap.test.js)
// bounds a checkpoint's `fold.recentMessages` when it is WRITTEN. It does nothing for a
// checkpoint that was already persisted (to `conversation_sources.continuation`) BEFORE the
// write-cap shipped, or written with the flag off — the next READ of that blob still parses it
// at full, unbounded size, and every downstream copy (fold clone, partial-mutation-continuation
// clone/spread, the redundant re-parse in commitProviderAppend) inherits the bloat. `_capCheckpointOnRead`
// is the symmetric read-side complement: same flag (`CTM_MEMDA_CHECKPOINT_TEXT_CAP`), same
// `_capCheckpointMessage` logic, applied once right after `JSON.parse(durableSource.continuation)`.
//
// This suite proves: (1) a persisted-shaped, unbounded checkpoint is bounded after the read-cap,
// (2) flag off leaves it unbounded, (3) permission-card recentMessages entries are exempt
// (identical exemption to the write-cap, for identical reasons), (4) a read-capped checkpoint still
// folds correctly on resume — uuids, parent links and turn continuity survive for NORMAL
// (non-oversized) messages, and (5) the committed-row content path (rows produced from a NEW
// chunk folded against a read-capped prior checkpoint) is unaffected — full text, not capped.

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

// Build a "persisted-shaped" checkpoint the way `JSON.parse(durableSource.continuation)` would
// hand one back — NOT via foldMemdaIncrementalDelta (which would apply the write-cap itself and
// defeat the point of testing the read-cap against an already-bloated blob).
function persistedCheckpointWithBigMessages(mod, count, sizeBytes) {
  const checkpoint = mod.createMemdaDeltaCheckpoint({ consumedBytes: 12345 });
  const big = 'X'.repeat(sizeBytes);
  const recentMessages = [];
  const parentLinks = [];
  let prevUuid = null;
  for (let i = 0; i < count; i += 1) {
    const uuid = `big-${i}`;
    recentMessages.push({
      uuid,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: big,
      timestamp: 1700000000000 + i,
    });
    parentLinks.push([uuid, prevUuid]);
    prevUuid = uuid;
  }
  checkpoint.fold.recentMessages = recentMessages;
  checkpoint.fold.parentLinks = parentLinks;
  return checkpoint;
}

test('_capCheckpointOnRead bounds an already-persisted, unbounded checkpoint (flag default ON)', () => {
  const { mod, restore } = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: undefined });
  try {
    const checkpoint = persistedCheckpointWithBigMessages(mod, 64, 1_000_000); // 64 x ~1MB
    const uncappedSize = JSON.stringify(checkpoint).length;
    assert.ok(uncappedSize > 40 * 1024 * 1024, `fixture should reproduce unbounded bloat, got ${uncappedSize}`);

    const result = mod._capCheckpointOnRead(checkpoint);
    assert.equal(result, checkpoint, 'mutates and returns the same object (in place, like the write-cap)');

    const cappedSize = JSON.stringify(checkpoint).length;
    // Uncapped ~64 x 1MB =~ 64MB+. Bounded: 64 x (64KB cap + small overhead).
    const upperBound = 64 * (65536 + 4096);
    assert.ok(cappedSize < upperBound, `read-capped checkpoint should be bounded (< ${upperBound}), got ${cappedSize}`);
    assert.ok(cappedSize < uncappedSize / 5, `capped (${cappedSize}) should be far smaller than uncapped (${uncappedSize})`);

    const truncated = checkpoint.fold.recentMessages.filter((m) => m.metadata && m.metadata.checkpointTextTruncated === true);
    assert.ok(truncated.length > 0, 'at least one retained message was truncated');
    for (const m of truncated) {
      assert.ok(m.content.length < 1_000_000, 'truncated content is smaller than the 1MB source');
      assert.ok(m.content.includes('[checkpoint-truncated]'), 'truncation is marked in the text itself');
    }
  } finally {
    restore();
  }
});

test('flag OFF leaves the persisted checkpoint unbounded (proves the read-cap is what shrinks it)', () => {
  const { mod, restore } = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: '0' });
  try {
    const checkpoint = persistedCheckpointWithBigMessages(mod, 64, 1_000_000);
    const beforeSize = JSON.stringify(checkpoint).length;
    const result = mod._capCheckpointOnRead(checkpoint);
    const afterSize = JSON.stringify(result).length;
    assert.equal(afterSize, beforeSize, 'flag off is a no-op');
    for (const m of checkpoint.fold.recentMessages) {
      assert.equal(m.metadata && m.metadata.checkpointTextTruncated, undefined, 'flag off never marks truncation');
    }
  } finally {
    restore();
  }
});

test('permission-card recentMessages entries are exempt from read-cap truncation', () => {
  const { mod, restore } = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: undefined });
  try {
    const hugeCommand = 'echo '.padEnd(200_000, 'Y');
    const checkpoint = mod.createMemdaDeltaCheckpoint({ consumedBytes: 999 });
    checkpoint.fold.recentMessages = [
      {
        uuid: 'perm-req-1',
        role: 'assistant',
        content: hugeCommand,
        metadata: { permission: { status: 'pending', permId: 'perm-1' } },
      },
      {
        uuid: 'normal-1',
        role: 'assistant',
        content: 'Z'.repeat(500_000),
      },
    ];
    mod._capCheckpointOnRead(checkpoint);
    const permMessage = checkpoint.fold.recentMessages.find((m) => m.uuid === 'perm-req-1');
    const normalMessage = checkpoint.fold.recentMessages.find((m) => m.uuid === 'normal-1');
    assert.equal(permMessage.content, hugeCommand, 'permission-card content untouched by read-cap');
    assert.equal(permMessage.metadata.checkpointTextTruncated, undefined, 'permission card never marked truncated');
    assert.ok(normalMessage.content.length < 500_000, 'non-permission message IS capped');
    assert.equal(normalMessage.metadata.checkpointTextTruncated, true);
  } finally {
    restore();
  }
});

test('read-cap on module load is a no-op when there is no fold.recentMessages / non-object input', () => {
  const { mod, restore } = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: undefined });
  try {
    assert.equal(mod._capCheckpointOnRead(null), null);
    assert.equal(mod._capCheckpointOnRead(undefined), undefined);
    const noFold = { version: 1, consumedBytes: 0 };
    assert.deepEqual(mod._capCheckpointOnRead(noFold), noFold);
    const emptyFold = { version: 1, fold: {} };
    assert.deepEqual(mod._capCheckpointOnRead(emptyFold), emptyFold);
  } finally {
    restore();
  }
});

test('round-trip: read-cap then fold-resume preserves uuids, parent links and turn continuity for normal messages', () => {
  const { mod, restore } = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: undefined });
  try {
    // First delta produces a small, normal-sized checkpoint (as if freshly written).
    const firstLines = [
      { type: 'user', uuid: 'u1', parentUuid: null, timestamp: 1700000000000, content: 'investigate the bug' },
      { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: 1700000000100, content: 'looking into it now' },
    ];
    const chunk1 = jsonl(firstLines);
    const folded1 = mod.foldMemdaIncrementalDelta(mod.createMemdaDeltaCheckpoint(), chunk1, { consumedBytes: chunk1.length });

    // Simulate the persist -> reload round trip: serialize to a string (as conversation_sources
    // .continuation would be), JSON.parse it back (as api-prompts.js:2741 does), then apply the
    // read-cap (as the fix now does immediately after that parse).
    const reloaded = JSON.parse(JSON.stringify(folded1.checkpoint));
    mod._capCheckpointOnRead(reloaded);

    // Resume with a second delta against the read-capped, reloaded checkpoint.
    const secondLines = [
      { type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: 1700000000200, content: 'found the root cause' },
      { type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: 1700000000300, content: 'fixed it, tests are green' },
    ];
    const chunk2 = jsonl(secondLines);
    const folded2 = mod.foldMemdaIncrementalDelta(reloaded, chunk2, { consumedBytes: chunk1.length + chunk2.length });

    const byUuid = new Map(folded2.checkpoint.fold.recentMessages.map((m) => [m.uuid, m]));
    assert.equal(byUuid.get('u1').content, 'investigate the bug', 'u1 content untouched (well under cap)');
    assert.equal(byUuid.get('a1').content, 'looking into it now');
    assert.equal(byUuid.get('u2').content, 'found the root cause');
    assert.equal(byUuid.get('a2').content, 'fixed it, tests are green');

    const parentLinks = new Map(folded2.checkpoint.fold.parentLinks);
    assert.equal(parentLinks.get('a1'), 'u1');
    assert.equal(parentLinks.get('u2'), 'a1');
    assert.equal(parentLinks.get('a2'), 'u2');

    const a2 = folded2.messages.find((m) => m.uuid === 'a2');
    assert.ok(a2, 'a2 present in delta-2 projection');
    assert.equal(a2.displayParentUuid, 'u2', 'turn continuity survives the read-cap -> resume round trip');
  } finally {
    restore();
  }
});

test('committed-row content path is unaffected by the read-cap: a NEW oversized message folded against a read-capped prior checkpoint stays full text', () => {
  const { mod, restore } = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: undefined });
  try {
    // Prior checkpoint (as if reloaded from a persisted, already-bloated blob) gets read-capped.
    const prior = persistedCheckpointWithBigMessages(mod, 4, 200_000);
    mod._capCheckpointOnRead(prior);
    for (const m of prior.fold.recentMessages) {
      assert.ok(m.content.length < 200_000, 'prior recentMessages are capped by the read-cap');
    }

    // A NEW delta introduces a brand-new oversized message. Its COMMITTED row content (what
    // messagesToMutations/commitProviderAppend writes to session_message_rows) must be the full,
    // untruncated text — the read-cap only ever touches the prior checkpoint's resume copy, never
    // the live fold state that produces committed rows for the CURRENT delta.
    const huge = 'Z'.repeat(500_000);
    const lines = [
      { type: 'user', uuid: 'new-u1', parentUuid: null, timestamp: 1700000009000, content: 'dump the file' },
      { type: 'assistant', uuid: 'new-a1', parentUuid: 'new-u1', timestamp: 1700000009100, content: huge },
    ];
    const chunk = jsonl(lines);
    const folded = mod.foldMemdaIncrementalDelta(prior, chunk, { consumedBytes: prior.consumedBytes + chunk.length });

    const committed = folded.messages.find((m) => m.uuid === 'new-a1');
    assert.ok(committed, 'new-a1 present in the committed-row projection');
    assert.equal(committed.text, huge, 'committed row content is FULL text, unaffected by the read-cap on the prior checkpoint');

    // The checkpoint's own NEW retained copy is capped by the (unrelated) write-cap, as before.
    const checkpointCopy = folded.checkpoint.fold.recentMessages.find((m) => m.uuid === 'new-a1');
    assert.ok(checkpointCopy.content.length < huge.length, 'new checkpoint copy is capped by the write-cap');
  } finally {
    restore();
  }
});

// Read-side complement — a checkpoint persisted before this cap
// shipped (or with the flag off at write time) can still carry an unbounded
// `fold.pendingToolCalls[*].output`/`pendingTurnSegments[*]`/`pendingProviderAttempts[*]`; the
// next READ must heal it, exactly like the recentMessages read-cap above.
test('_capCheckpointOnRead bounds an already-persisted pendingToolCalls/pendingTurnSegments/pendingProviderAttempts payload', () => {
  const { mod, restore } = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: undefined });
  try {
    const checkpoint = mod.createMemdaDeltaCheckpoint({ consumedBytes: 42 });
    checkpoint.fold.pendingToolCalls = [
      { id: 'tc1', name: 'read_file', status: 'done', output: 'Z'.repeat(5 * 1024 * 1024) },
    ];
    checkpoint.fold.pendingTurnSegments = [
      { kind: 'narration', messageId: 'msg-1', text: 'N'.repeat(2 * 1024 * 1024) },
    ];
    checkpoint.fold.pendingProviderAttempts = [
      { attempt: 1, message: 'retry', providerError: { rawMessage: 'E'.repeat(2 * 1024 * 1024) } },
    ];
    const uncappedSize = Buffer.byteLength(JSON.stringify(checkpoint), 'utf8');
    assert.ok(uncappedSize > 8 * 1024 * 1024, `fixture should reproduce unbounded bloat, got ${uncappedSize}`);

    const result = mod._capCheckpointOnRead(checkpoint);
    assert.equal(result, checkpoint, 'mutates and returns the same object');

    const cappedSize = Buffer.byteLength(JSON.stringify(checkpoint), 'utf8');
    assert.ok(cappedSize < 1024 * 1024, `read-capped checkpoint must be under the 1 MiB envelope, got ${cappedSize}`);

    assert.equal(checkpoint.fold.pendingToolCalls[0].outputTruncated, true, 'pendingToolCalls entry marked truncated');
    assert.equal(checkpoint.fold.pendingTurnSegments[0].outputTruncated, true, 'pendingTurnSegments entry marked truncated');
    assert.equal(checkpoint.fold.pendingProviderAttempts[0].outputTruncated, true, 'pendingProviderAttempts entry marked truncated');
  } finally {
    restore();
  }
});

test('flag OFF leaves pendingToolCalls unbounded on read (proves the read-cap is what shrinks it)', () => {
  const { mod, restore } = loadModule({ CTM_MEMDA_CHECKPOINT_TEXT_CAP: '0' });
  try {
    const checkpoint = mod.createMemdaDeltaCheckpoint({ consumedBytes: 42 });
    checkpoint.fold.pendingToolCalls = [
      { id: 'tc1', name: 'read_file', status: 'done', output: 'Z'.repeat(5 * 1024 * 1024) },
    ];
    const beforeSize = Buffer.byteLength(JSON.stringify(checkpoint), 'utf8');
    mod._capCheckpointOnRead(checkpoint);
    const afterSize = Buffer.byteLength(JSON.stringify(checkpoint), 'utf8');
    assert.equal(afterSize, beforeSize, 'flag off is a no-op');
    assert.equal(checkpoint.fold.pendingToolCalls[0].outputTruncated, undefined);
  } finally {
    restore();
  }
});
