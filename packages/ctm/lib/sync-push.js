'use strict';

// The two pieces of sync
// plumbing that must stay OUT of server.js (it must not grow) and out of
// the worker's own module (they are pure, and both sides need them). server.js wires the HTTP
// status; lib/hosted-sync-worker.js wires the byte budget.

// ≤ 1 MiB of JSON per request. The route's own body cap is 2 MiB, so a
// count-only batch (100 rows of a large prompt body) could exceed the wire budget while looking
// small; batching by bytes is what actually bounds the request.
const MAX_BATCH_BYTES = 1024 * 1024;

// apiSyncApply/apiSyncResync/apiSyncOutboxAck answered `200 {}`
// for a rejected batch. These are the reasons a receiver's apply can return with `ok:false`;
// `sync_gap` (a seq hole) and the content-generation/ownership fences are terminal for this
// batch — the sender must see them as a conflict, not as success, or it advances its own HWM
// past entries the receiver never applied (permanent, silent divergence).
const SYNC_APPLY_CONFLICT_STATUS = Object.freeze({
  sync_gap: 409,
  source_instance_mismatch: 409,
  session_owned_locally: 409,
  content_generation_stale: 409,
  content_generation_ahead: 409,
  content_generation_fenced: 409,
  unsupported_entity: 409,
});

function syncApplyResponseStatus(result) {
  if (!result) return 500;
  if (result.ok !== false) return 200;
  const reason = String(result.conflict?.reason || result.error || '').trim();
  const mapped = SYNC_APPLY_CONFLICT_STATUS[reason];
  if (mapped) return mapped;
  // Any other content_generation* / sync_* reason is a conflict-shaped rejection too (e.g. a
  // future fence); only a genuinely malformed request falls through to 400.
  if (reason.startsWith('content_generation') || reason.startsWith('sync_')) return 409;
  return 400;
}

function jsonByteLength(value) {
  return Buffer.byteLength(JSON.stringify(value === undefined ? null : value), 'utf8');
}

// The longest PREFIX of `entries` whose JSON stays within `maxBytes`. Always at least one
// entry: a single entry larger than the budget cannot be split, and returning an empty batch
// would stall the caller in a loop that never makes progress.
function batchEntriesByBytes(entries, maxBytes = MAX_BATCH_BYTES) {
  const list = Array.isArray(entries) ? entries : [];
  const budget = Math.max(1024, Number(maxBytes || MAX_BATCH_BYTES) || MAX_BATCH_BYTES);
  const batch = [];
  let bytes = 2; // the enclosing []
  for (const entry of list) {
    const size = jsonByteLength(entry) + 1; // + comma
    if (batch.length && bytes + size > budget) break;
    batch.push(entry);
    bytes += size;
  }
  return batch;
}

module.exports = {
  MAX_BATCH_BYTES,
  SYNC_APPLY_CONFLICT_STATUS,
  syncApplyResponseStatus,
  jsonByteLength,
  batchEntriesByBytes,
};
