'use strict';

function selectOrphanedInputEnvelopes(rows, options = {}) {
  const now = Number(options.now || Date.now());
  const olderThanMs = Math.max(0, Number(options.olderThanMs || 5000));
  const limit = Math.max(1, Math.min(Number(options.limit || 200), 1000));
  return (Array.isArray(rows) ? rows : [])
    .filter(row => ['received', 'accepted'].includes(String(row?.result || '').toLowerCase()))
    .filter(row => now - Number(row?.updatedAtMs || row?.updated_at_ms || row?.acceptedAtMs || row?.accepted_at_ms || 0) >= olderThanMs)
    .sort((a, b) => Number(a?.createdAtMs || a?.created_at_ms || 0) - Number(b?.createdAtMs || b?.created_at_ms || 0))
    .slice(0, limit);
}

module.exports = { selectOrphanedInputEnvelopes };
