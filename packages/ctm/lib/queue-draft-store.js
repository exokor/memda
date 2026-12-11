'use strict';

// The
// per-session queue-draft store. Pure of server globals — every collaborator (the
// settings db, the prefix lister, the session predicate, the clock) is injected by
// the caller, so the module can be unit-tested against a fake db and a fake clock.
//
// An empty queue draft is no row. The GET default (`{items:[], mode:'manual'}`
// api-prompts.js handleGetQueueDraft) already equals the empty draft, so deleting the
// row loses nothing the client can observe.
// An hourly sweep deletes empty drafts and the drafts of sessions CTM no longer
// knows, once they are older than DRAFT_ORPHAN_AGE_MS, re-reading each row immediately
// before the delete so a row that changed since the listing is kept.

const QUEUE_DRAFT_PREFIX = 'queue_draft_';
const MEMDA_DRAFT_PREFIX = 'memda_draft_';
const DRAFT_PREFIXES = [QUEUE_DRAFT_PREFIX, MEMDA_DRAFT_PREFIX];

// An orphan draft must be untouched for 14 days before the sweep removes it.
const DRAFT_ORPHAN_AGE_MS = 14 * 24 * 3600 * 1000;
// The sweep runs at most once an hour (the caller owns the timestamp).
const DRAFT_SWEEP_INTERVAL_MS = 3600 * 1000;

function queueDraftKey(sessionId) {
  return QUEUE_DRAFT_PREFIX + sessionId;
}

function memdaDraftKey(sessionId) {
  return MEMDA_DRAFT_PREFIX + sessionId;
}

/** An empty queue draft has no items and mode 'manual' (or an absent mode). */
function isEmptyQueueDraft(draft) {
  const items = draft && Array.isArray(draft.items) ? draft.items : [];
  const mode = draft && typeof draft === 'object' ? draft.mode : undefined;
  return items.length === 0 && (mode === undefined || mode === null || mode === 'manual');
}

/** Memda composer draft: an empty (or non-string) text is no row. */
function isEmptyMemdaDraft(draft) {
  return !draft || typeof draft !== 'object' || typeof draft.text !== 'string' || draft.text === '';
}

/** Write a queue draft, or delete the row when it is empty. */
async function writeQueueDraft(db, sessionId, draft) {
  const key = queueDraftKey(sessionId);
  if (isEmptyQueueDraft(draft)) return db.deleteSetting(key);
  return db.setSetting(key, draft);
}

/** The DELETE route removes the row (it is not rewritten as an empty object). */
async function deleteQueueDraft(db, sessionId) {
  return db.deleteSetting(queueDraftKey(sessionId));
}

/**
 * A Memda composer draft is written as-is, an empty one included. Unlike a queue draft, its row is a
 * TOMBSTONE: handleSaveMemdaDraft refuses a write older than the stored `updatedAt`
 * (isStaleMemdaDraftWrite), so deleting the row on clear would let a delayed save from another tab
 * resurrect text that was already sent. Empty Memda rows are removed only by the sweep, once older
 * than DRAFT_ORPHAN_AGE_MS — far past any in-flight write.
 */
async function writeMemdaDraft(db, sessionId, draft) {
  return db.setSetting(memdaDraftKey(sessionId), draft);
}

/** The Memda draft DELETE route keeps the tombstone (empty text, fresh updatedAt); see writeMemdaDraft. */
async function deleteMemdaDraft(db, sessionId, now = Date.now()) {
  return db.setSetting(memdaDraftKey(sessionId), { text: '', updatedAt: now });
}

/** The hourly gate. `lastAt` is the caller's stored timestamp (0 = never). */
function draftSweepDue(lastAt, now) {
  return Number(now) - Number(lastAt || 0) >= DRAFT_SWEEP_INTERVAL_MS;
}

// The shape for the two families: an empty queue draft, or an empty composer text.
function _isEmptyDraft(prefix, value) {
  return prefix === MEMDA_DRAFT_PREFIX ? isEmptyMemdaDraft(value) : isEmptyQueueDraft(value);
}

// Ages a queue draft on its own `savedAt`; the Memda composer draft on its `updatedAt`
// (the same logical timestamp its writer stores in the row's value). A missing/non-numeric
// timestamp cannot be aged, so such a row is kept unless it is empty.
function _draftTimestamp(prefix, value) {
  const v = value && typeof value === 'object' ? value : {};
  const raw = prefix === MEMDA_DRAFT_PREFIX ? v.updatedAt : v.savedAt;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

const _ROW_ABSENT = Symbol('queue-draft-row-absent');

/**
 * One orphan-draft sweep over both draft families.
 *   listByPrefix(prefix) -> [{key, value}]   (a settings-store prefix read)
 *   isSessionKnown(id)   -> boolean          (live session OR its canonical DB row)
 *   now                  -> epoch ms         (the injected clock)
 * Returns {scanned, deleted, kept}. A row is deleted when it is an empty draft or when
 * its session is unknown to `isSessionKnown` and its timestamp is older than
 * DRAFT_ORPHAN_AGE_MS; immediately before each delete the row is re-read and a value that
 * changed since the listing (or vanished) is kept instead.
 */
async function sweepDrafts({ db, listByPrefix, isSessionKnown, now }) {
  const at = Number(now);
  const clock = Number.isFinite(at) ? at : Date.now();
  const result = { scanned: 0, deleted: 0, kept: 0 };
  for (const prefix of DRAFT_PREFIXES) {
    const rows = (await listByPrefix(prefix)) || [];
    for (const row of rows) {
      if (!row || typeof row.key !== 'string' || !row.key.startsWith(prefix)) continue;
      result.scanned += 1;
      const value = row.value;
      const ts = _draftTimestamp(prefix, value);
      const aged = ts !== null && clock - ts > DRAFT_ORPHAN_AGE_MS;
      const empty = _isEmptyDraft(prefix, value);
      // An empty queue draft carries nothing (GET returns the same default), so it goes at once. An empty
      // Memda draft is a stale-write tombstone (see writeMemdaDraft), so it goes only once aged.
      let doomed = prefix === MEMDA_DRAFT_PREFIX ? (empty && aged) : empty;
      if (!doomed) doomed = aged && !isSessionKnown(row.key.slice(prefix.length));
      if (!doomed) {
        result.kept += 1;
        continue;
      }
      // Re-read the row immediately before deleting; a value that changed since the
      // listing (including one already gone) is never deleted on the stale reading.
      const current = await db.getSetting(row.key, _ROW_ABSENT);
      if (current !== value && JSON.stringify(current) !== JSON.stringify(value)) {
        result.kept += 1;
        continue;
      }
      await db.deleteSetting(row.key);
      result.deleted += 1;
    }
  }
  return result;
}

module.exports = {
  QUEUE_DRAFT_PREFIX,
  MEMDA_DRAFT_PREFIX,
  DRAFT_ORPHAN_AGE_MS,
  DRAFT_SWEEP_INTERVAL_MS,
  queueDraftKey,
  memdaDraftKey,
  isEmptyQueueDraft,
  isEmptyMemdaDraft,
  writeQueueDraft,
  deleteQueueDraft,
  writeMemdaDraft,
  deleteMemdaDraft,
  draftSweepDue,
  sweepDrafts,
};
