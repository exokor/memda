'use strict';

// The queue-draft GET overlays the durable, in-memory queue-engine item status
// onto the stored draft snapshot, so every reader (desktop, phone) sees the
// same truth without the GET writing anything back. Pure: no requires,
// no I/O, never mutates the draft it is handed.

// Only durable statuses that mean "the engine owns this item's fate" overlay a
// draft. A durable `pending` is deliberately excluded: the draft's
// queued/pending/confirming vocabulary stays client-owned.
const OVERLAY_STATUSES = new Set(['sending', 'sent', 'skipped', 'failed']);

// Missing / non-numeric / non-positive timestamps count as 0.
function _draftStatusTimestamp(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function overlayQueueDraftStatuses(draft, statusMap) {
  if (!draft || typeof draft !== 'object' || !Array.isArray(draft.items)) return draft;
  if (!statusMap || statusMap.size === 0) return { ...draft, items: draft.items.slice() };
  const items = draft.items.map((item) => {
    if (!item || typeof item !== 'object' || !item.id) return item;
    const durable = statusMap.get(item.id);
    if (!durable || !OVERLAY_STATUSES.has(durable.status)) return item;
    const durableAt = _draftStatusTimestamp(durable.statusUpdatedAt);
    const draftAt = _draftStatusTimestamp(item.statusUpdatedAt);
    // Newest timestamp wins, tie goes to the durable status.
    if (durableAt < draftAt) return item;
    return { ...item, status: durable.status, statusUpdatedAt: durable.statusUpdatedAt };
  });
  return { ...draft, items };
}

module.exports = { overlayQueueDraftStatuses, OVERLAY_STATUSES };
