'use strict';

const crypto = require('node:crypto');

function mutationBatchSignature(mutations) {
  const hash = crypto.createHash('sha256');
  for (const mutation of mutations || []) {
    hash.update(String(mutation.op || 'upsert')).update('\0');
    hash.update(String(mutation.sourceEventKey || '')).update('\0');
    hash.update(String(mutation.eventHash || '')).update('\0');
    hash.update(String(mutation.role || '')).update('\0');
    hash.update(String(mutation.timestamp || '')).update('\0');
    hash.update(String(mutation.text || '')).update('\0');
  }
  return hash.digest('hex');
}

function resolvePendingMutationOffset(checkpoint, nextCheckpoint, mutations) {
  const pending = checkpoint?.pendingCommit;
  if (!pending || typeof pending !== 'object') return 0;
  const signature = mutationBatchSignature(mutations);
  if (Number(pending.fromBytes || 0) !== Number(checkpoint?.consumedBytes || 0)
      || Number(pending.toBytes || 0) !== Number(nextCheckpoint?.consumedBytes || 0)
      || String(pending.signature || '') !== signature) return 0;
  return Math.max(0, Math.min((mutations || []).length, Number(pending.mutationOffset || 0)));
}

function createPartialMutationContinuation(checkpoint, nextCheckpoint, mutations, baseOffset = 0) {
  // RD-3 (copy-reduction): `checkpoint` is immutable from this point on — the caller only reads
  // it (resolvePendingMutationOffset already ran, and neither field below is written back into
  // it) — so a full `JSON.parse(JSON.stringify(checkpoint))` deep clone of a potentially
  // multi-MB checkpoint (fold.recentMessages etc.) is pure waste purely to attach a tiny
  // `pendingCommit` marker. A shallow spread copies field REFERENCES, not array/string contents;
  // `consumedBytes`/other pendingCommit fields below are taken directly from the `checkpoint` /
  // `nextCheckpoint` params, not from `rest`, so this carries the PRIOR checkpoint.consumedBytes
  // exactly like the deep-cloned version did (see resolvePendingMutationOffset, which compares
  // pending.fromBytes === (the resumed) checkpoint.consumedBytes).
  const { pendingCommit: _priorPendingCommit, ...rest } = checkpoint || {};
  const signature = mutationBatchSignature(mutations);
  return (committedMutations) => ({
    ...rest,
    pendingCommit: {
      fromBytes: Number(checkpoint?.consumedBytes || 0),
      toBytes: Number(nextCheckpoint?.consumedBytes || 0),
      signature,
      mutationOffset: Math.max(0, Number(baseOffset || 0) + Number(committedMutations || 0)),
    },
  });
}

module.exports = {
  createPartialMutationContinuation,
  mutationBatchSignature,
  resolvePendingMutationOffset,
};
