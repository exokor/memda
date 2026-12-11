'use strict';

// The two voice-store primitives the writing pack and the pair store share. They live
// in this leaf so memory/writing-pairs.js and memory/writing-pack.js can both use them without requiring
// each other (lint/dependency-rules.json forbids the cycle). writing-pack.js re-exports both names, so
// accepted-finals.js, relabel-backfill.js and bin/writing-seed.js are unchanged.

const brain = require('../brain');
const envFlags = require('../lib/env-flags');
const { brainWrite } = require('../loops/brain-write');

// The owner's Slack self-DM channel, or null when it is not known on this machine (no
// SLACK_OWNER_USER_ID, no alias row, or a brain without the alias table). Sends there are the owner
// talking TO an agent — instruction, never voice — and there is deliberately no heuristic fallback.
function resolveSelfDmChannel(db) {
  if (!db || typeof db.prepare !== 'function') return null;
  const ownerId = envFlags.strFlag('SLACK_OWNER_USER_ID', '');
  if (!ownerId) return null;
  try {
    const row = db.prepare('SELECT channel_id FROM slack_conversation_aliases WHERE user_id = ?')
      .get(String(ownerId));
    const channel = row && row.channel_id ? String(row.channel_id) : '';
    return channel || null;
  } catch {
    return null; // expected: a brain without slack_conversation_aliases (bootstrap) -> unresolved
  }
}

// One voice-store row through the brain's ONE write seam (deterministic id, dedup by source+source_id);
// a repeat answers the existing id with `duplicate: true`.
//
// The write goes through `brainWrite('insertMemory', …)` (loops/brain-write.js) like every
// other `memories` writer, never `brain.insertMemory` on THIS process's own handle. On the Memda
// daemon main thread that handle's cross-process write lock is installed with a 0 ms fail-fast timeout
// (brain.js `_sqliteWriteLockTimeoutMs`), so a direct insert throws `SQLITE_WRITE_LOCK_BUSY` the instant
// the brain-owner worker holds the lock. `brainWrite` routes to the owner worker's own serialized
// handle (whose lock waits up to 5000 ms), so the contention disappears instead of being retried.
// `insertMemory` is deliberately NOT in `loops/brain-write.js`'s `localWrites` map, so the seam always
// takes the owner route. The duplicate lookup stays a local read on this process's handle.
async function writeMemoryRow(mem) {
  const inserted = await brainWrite('insertMemory', mem);
  if (inserted) return { id: inserted.id, duplicate: false };
  const db = brain.ensureDb();
  const existing = db.prepare('SELECT id FROM memories WHERE source = ? AND source_id = ?')
    .get(mem.source, mem.source_id);
  return { id: existing?.id ?? null, duplicate: true };
}

module.exports = { resolveSelfDmChannel, writeMemoryRow };
