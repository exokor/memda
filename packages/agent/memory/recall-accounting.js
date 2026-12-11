'use strict';

const crypto = require('node:crypto');

const RECALL_MEMORY_TYPES = new Set([
  'coding_journal',
  'coding_journal_segment',
  'agent_diary',
]);

function recalledMemoryIds(rows) {
  const ids = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const type = String(row?.memory_type || row?.memoryType || row?.summary_type || '');
    const id = String(row?.memory_id || row?.id || '').trim();
    if (!RECALL_MEMORY_TYPES.has(type) || !id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= 100) break;
  }
  return ids;
}

function recallReceiptId(toolName, ids, nowMs = Date.now()) {
  // A minute bucket deduplicates transport/tool replay without preventing a real
  // later recall from refreshing last_accessed before stale archival.
  const bucket = Math.floor(Number(nowMs) / 60_000);
  return `mcp-memory-recall:${crypto.createHash('sha256')
    .update(JSON.stringify([String(toolName || ''), bucket, [...ids].sort()]))
    .digest('hex')}`;
}

function scheduleMemoryRecall(rows, options = {}) {
  const ids = recalledMemoryIds(rows);
  if (!ids.length) return { scheduled: false, ids, promise: Promise.resolve({ touched: 0 }) };
  let client = options.client || null;
  if (!client) {
    try { client = require('../lib/brain-owner-worker-client').getSharedBrainOwnerClient(); }
    catch { client = null; }
  }
  if (typeof client?.markMemoriesRecalled !== 'function') {
    return { scheduled: false, ids, promise: Promise.resolve({ touched: 0 }) };
  }
  const recallId = options.recallId || recallReceiptId(options.toolName, ids, options.nowMs);
  const promise = Promise.resolve(client.markMemoriesRecalled(ids, { recallId }, { bestEffort: true }))
    .catch((error) => {
      try { options.logger?.warn?.(`[memory-recall] accounting failed: ${error.message}`); } catch { /* expected: options.logger is caller-supplied; a throw from its warn() must not replace the accounting `error` that is already being reported to the caller in the resolved value returned on the next line */ }
      return { touched: 0, error: error?.message || String(error) };
    });
  return { scheduled: true, ids, recallId, promise };
}

module.exports = {
  RECALL_MEMORY_TYPES,
  recallReceiptId,
  recalledMemoryIds,
  scheduleMemoryRecall,
};
