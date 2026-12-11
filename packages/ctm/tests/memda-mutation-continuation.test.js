'use strict';

// `createPartialMutationContinuation`
// used to do `JSON.parse(JSON.stringify(checkpoint))` to build its `base` before attaching a tiny
// `pendingCommit` marker — a full deep clone of the (potentially multi-MB) prior checkpoint, on
// every giant-import op, purely to avoid mutating a field the caller never mutates again anyway.
// This suite proves: (1) the returned partial continuation shares nested object references with
// the input `checkpoint` (no deep clone), (2) the checkpoint is never round-tripped through
// JSON.stringify/parse, (3) the original checkpoint is left untouched (no accidental mutation via
// the shallow spread), and (4) `resolvePendingMutationOffset` resumes to the IDENTICAL offset as
// before this change, including the "partial continuation carries the PRIOR consumedBytes"
// invariant the resume comparison depends on.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  createPartialMutationContinuation,
  resolvePendingMutationOffset,
} = require('../lib/conversation-import/memda-mutation-continuation');

test('createPartialMutationContinuation does not deep-clone the checkpoint (shares nested references)', () => {
  const checkpoint = {
    version: 1,
    consumedBytes: 100,
    prefixGuard: 'g',
    fold: { recentMessages: [{ uuid: 'a', content: 'hi' }], parentLinks: [['a', null]] },
  };
  const nextCheckpoint = { consumedBytes: 200 };
  const mutations = [{ op: 'upsert', sourceEventKey: 'e1', role: 'user', text: 'hi', timestamp: 't1' }];

  const partialFn = createPartialMutationContinuation(checkpoint, nextCheckpoint, mutations, 0);
  const partial = partialFn(1);

  assert.equal(partial.fold, checkpoint.fold, 'fold is the SAME object reference, not a deep clone');
  assert.equal(partial.fold.recentMessages, checkpoint.fold.recentMessages, 'recentMessages array is the same reference');
  assert.equal(partial.fold.recentMessages[0], checkpoint.fold.recentMessages[0], 'individual message objects share reference');
});

test('createPartialMutationContinuation never JSON.stringifies the checkpoint (no deep-clone roundtrip)', () => {
  const checkpoint = { version: 1, consumedBytes: 50, fold: { recentMessages: [{ uuid: 'x', content: 'y' }] } };
  const nextCheckpoint = { consumedBytes: 150 };
  const mutations = [];

  const originalStringify = JSON.stringify;
  let stringifiedCheckpointOrFold = false;
  JSON.stringify = (value, ...rest) => {
    if (value === checkpoint || value === checkpoint.fold || value === checkpoint.fold.recentMessages) {
      stringifiedCheckpointOrFold = true;
    }
    return originalStringify(value, ...rest);
  };
  try {
    const partialFn = createPartialMutationContinuation(checkpoint, nextCheckpoint, mutations, 0);
    partialFn(0);
  } finally {
    JSON.stringify = originalStringify;
  }
  assert.equal(stringifiedCheckpointOrFold, false, 'checkpoint/fold must never be JSON.stringify-d (that implies a deep-clone roundtrip)');
});

test('does not mutate the input checkpoint; the returned pendingCommit is a fresh object', () => {
  const checkpoint = { version: 1, consumedBytes: 10, pendingCommit: { mutationOffset: 99 }, fold: { recentMessages: [] } };
  const nextCheckpoint = { consumedBytes: 20 };
  const partialFn = createPartialMutationContinuation(checkpoint, nextCheckpoint, [], 0);

  assert.deepEqual(checkpoint.pendingCommit, { mutationOffset: 99 }, 'original checkpoint.pendingCommit is untouched');

  const partial = partialFn(0);
  assert.notEqual(partial.pendingCommit, checkpoint.pendingCommit, 'the NEW pendingCommit replaces (does not alias) the old one');
  assert.equal(partial.fold, checkpoint.fold, 'fold reference still shared (shallow copy)');
});

test('resolvePendingMutationOffset resumes to the identical offset as before the copy-reduction change', () => {
  const checkpoint = { version: 1, consumedBytes: 100, fold: { recentMessages: [] } };
  const nextCheckpoint = { consumedBytes: 300 };
  const mutations = [
    { op: 'upsert', sourceEventKey: 'e1', role: 'user', text: 'a' },
    { op: 'upsert', sourceEventKey: 'e2', role: 'assistant', text: 'b' },
    { op: 'upsert', sourceEventKey: 'e3', role: 'user', text: 'c' },
  ];
  const partialFn = createPartialMutationContinuation(checkpoint, nextCheckpoint, mutations, 0);
  // Simulate 2 mutations committed before an interruption persisted this partial continuation.
  const persistedPartial = partialFn(2);
  // Round-trip through JSON exactly as conversation_sources.continuation would (persist + reload).
  const reloaded = JSON.parse(JSON.stringify(persistedPartial));

  const offset = resolvePendingMutationOffset(reloaded, nextCheckpoint, mutations);
  assert.equal(offset, 2, 'resumes at the exact offset recorded before interruption');

  // A different mutation batch (different signature) must NOT resume from the stale offset.
  const differentMutations = [{ op: 'upsert', sourceEventKey: 'different', role: 'user', text: 'z' }];
  assert.equal(resolvePendingMutationOffset(reloaded, nextCheckpoint, differentMutations), 0, 'mismatched signature resets to 0');
});

test('the partial continuation carries the PRIOR checkpoint.consumedBytes (not nextCheckpoint), matching resume comparison', () => {
  const checkpoint = { version: 1, consumedBytes: 100, fold: { recentMessages: [] } };
  const nextCheckpoint = { consumedBytes: 300 };
  const mutations = [{ op: 'upsert', sourceEventKey: 'e1', role: 'user', text: 'a' }];

  const partialFn = createPartialMutationContinuation(checkpoint, nextCheckpoint, mutations, 0);
  const partial = partialFn(1);

  assert.equal(partial.consumedBytes, checkpoint.consumedBytes, 'partial continuation carries the PRIOR consumedBytes');
  assert.equal(partial.pendingCommit.fromBytes, 100);
  assert.equal(partial.pendingCommit.toBytes, 300);

  const offset = resolvePendingMutationOffset(partial, nextCheckpoint, mutations);
  assert.equal(offset, 1);
});

test('baseOffset accumulates correctly across repeated interruptions (multi-batch resume chain)', () => {
  const checkpoint = { version: 1, consumedBytes: 0, fold: { recentMessages: [] } };
  const nextCheckpoint = { consumedBytes: 1000 };
  const mutations = Array.from({ length: 10 }, (_, i) => ({ op: 'upsert', sourceEventKey: `e${i}`, role: 'user', text: `t${i}` }));

  // First interruption after 3 committed, baseOffset starts at 0.
  const firstPartial = createPartialMutationContinuation(checkpoint, nextCheckpoint, mutations, 0)(3);
  assert.equal(firstPartial.pendingCommit.mutationOffset, 3);

  // Resume resolves offset 3, then a SECOND partial is built with baseOffset=3 (as
  // api-prompts.js does via resolvePendingMutationOffset -> pendingOffset -> baseOffset).
  const resumedOffset = resolvePendingMutationOffset(firstPartial, nextCheckpoint, mutations);
  assert.equal(resumedOffset, 3);
  const secondPartial = createPartialMutationContinuation(checkpoint, nextCheckpoint, mutations, resumedOffset)(2);
  assert.equal(secondPartial.pendingCommit.mutationOffset, 5, 'baseOffset(3) + committedMutations(2) = 5');
});
