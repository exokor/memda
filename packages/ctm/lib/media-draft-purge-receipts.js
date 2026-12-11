'use strict';

// A deletion receipt stays queued until the live draft owner accepts it synchronously.
// Preparation must drain these receipts before publishing the store to readers.
function createMediaDraftPurgeReceipts({ getStore }) {
  const pending = new Set();
  function apply(store) {
    if (!pending.size || !store || typeof store.notePurgedAttachmentIds !== 'function') return [];
    const ids = [...pending];
    store.notePurgedAttachmentIds(ids);
    for (const id of ids) pending.delete(id);
    return ids;
  }
  function note(ids) {
    for (const id of (Array.isArray(ids) ? ids : [ids])) {
      const key = String(id || '').trim();
      if (key) pending.add(key);
    }
    return apply(getStore());
  }
  return { note, apply, pendingIds: () => [...pending] };
}

module.exports = { createMediaDraftPurgeReceipts };
