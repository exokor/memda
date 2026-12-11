'use strict';

// One-time migration: collapse reimport/forward-copy duplicates in session_message_rows.
//
// A resumed Codex session re-copies its ENTIRE prior conversation into each new rollout file, and
// the importer appended every copy under the one owning ctm_session_id — with a per-copy synthesized
// message_uuid (byte-offset derived) that defeated the UNIQUE(ctm_session_id, message_uuid) dedup.
// A resumed session can reach a large multiple of duplicate rows over its distinct texts. The fix
// (transcript-store.js contentMessageUuid) stops NEW duplication; this collapses what's already
// stored. Dedup key = (role, timestamp, text) — the same content identity contentMessageUuid hashes.
// It keeps the earliest copy (MIN(id)), re-densifies message_index to a contiguous 0..N-1, and
// rewrites each survivor's message_uuid to the content scheme so future re-copies dedup against it.
// Provider-uuid rows (Claude: dashed UUID) keep their native uuid (threading references it).

const crypto = require('node:crypto');

const { contentMessageUuid } = require('./transcript-store');

// A native provider uuid (Claude) looks like 8-4-4-4-12 hex. Our synthesized/content uuids are a
// bare 40-hex sha1. Only rewrite the synthesized ones; never clobber a provider uuid (parent_uuid
// threading points at it).
const PROVIDER_UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const ASSISTANT_SEMANTIC_DEDUPE_WINDOW_MS = 15 * 1000;

const FTS_TRIGGERS = ['session_message_rows_ai', 'session_message_rows_ad', 'session_message_rows_au'];

function _hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

// Bump when the dedup logic changes in a way that warrants a re-run on already-migrated installs.
// v2: assistant semantic-final dedup (the codex response_item/task_complete twin pair) was added
//     to _dedupKey AFTER installs had already migrated at v1, so their marker skipped the re-run
//     and the historical twins stayed in the row store — every rows-backed history compose
//     re-rendered the duplicated final blocks (a resumed session can carry many copies of the
//     same final block, across many sessions).
const DEDUP_VERSION = 2;

function _ensureStateTable(db) {
  db.exec('CREATE TABLE IF NOT EXISTS session_rows_dedup_state (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, removed INTEGER, uuid_rewritten INTEGER, done_at TEXT)');
}

function _sha1(value) {
  return crypto.createHash('sha1').update(String(value || '')).digest('hex');
}

function _semanticText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function _timestampMs(value) {
  const n = Date.parse(String(value || ''));
  return Number.isFinite(n) ? n : null;
}

function _dedupKey(row, state) {
  const role = String(row.role || '');
  const text = String(row.text || '');
  const exactTextHash = _sha1(text);
  if (role !== 'assistant') {
    return ['exact', role, String(row.timestamp || ''), exactTextHash].join('\0');
  }
  if (!state.assistantByText) state.assistantByText = new Map();
  const semanticHash = _sha1(_semanticText(text));
  const tsMs = _timestampMs(row.timestamp);
  const recent = state.assistantByText.get(semanticHash);
  if (recent && tsMs != null && recent.tsMs != null
      && Math.abs(tsMs - recent.tsMs) <= ASSISTANT_SEMANTIC_DEDUPE_WINDOW_MS) {
    return recent.key;
  }
  const key = ['assistant', String(row.timestamp || ''), semanticHash].join('\0');
  state.assistantByText.set(semanticHash, { key, tsMs });
  return key;
}

function _duplicateRowIdsForSession(db, ctmSessionId) {
  const seen = new Set();
  const deleteIds = [];
  const state = {};
  const rows = db.prepare(
    'SELECT id, role, timestamp, text FROM session_message_rows WHERE ctm_session_id = ? ORDER BY message_index, id'
  );
  for (const row of rows.iterate(ctmSessionId)) {
    const key = _dedupKey(row, state);
    if (seen.has(key)) deleteIds.push(row.id);
    else seen.add(key);
  }
  return deleteIds;
}

function _deleteIdsInBatches(db, deleteIds, batchSize = 1000) {
  let removed = 0;
  for (let i = 0; i < deleteIds.length; i += batchSize) {
    const ids = deleteIds.slice(i, i + batchSize);
    if (!ids.length) continue;
    removed += db.prepare(`DELETE FROM session_message_rows WHERE id IN (${ids.map(() => '?').join(',')})`)
      .run(...ids).changes;
  }
  return removed;
}

// Cheap one-row gate so the auto-migration runs ONCE per install (no full-table scan on later boots).
function isDedupDone(db) {
  if (!_hasTable(db, 'session_rows_dedup_state')) return false;
  try {
    const row = db.prepare('SELECT version FROM session_rows_dedup_state WHERE id=1').get();
    return !!row && Number(row.version) >= DEDUP_VERSION;
  } catch { return false; }
}

function markDedupDone(db, stats = {}) {
  _ensureStateTable(db);
  db.prepare(`INSERT INTO session_rows_dedup_state (id, version, removed, uuid_rewritten, done_at)
              VALUES (1, ?, ?, ?, datetime('now'))
              ON CONFLICT(id) DO UPDATE SET version=excluded.version, removed=excluded.removed, uuid_rewritten=excluded.uuid_rewritten, done_at=excluded.done_at`)
    .run(DEDUP_VERSION, Number(stats.removed || 0), Number(stats.uuidRewritten || 0));
}

// Count how many rows would be removed using the same semantic key as the live migration.
function analyze(db) {
  let total = 0;
  let distinct = 0;
  let sessions = 0;
  let currentSession = null;
  let seen = null;
  let state = null;
  const rows = db.prepare(
    'SELECT ctm_session_id, id, role, timestamp, text FROM session_message_rows ORDER BY ctm_session_id, message_index, id'
  );
  for (const row of rows.iterate()) {
    total++;
    if (row.ctm_session_id !== currentSession) {
      currentSession = row.ctm_session_id;
      seen = new Set();
      state = {};
      sessions++;
    }
    const key = _dedupKey(row, state);
    if (!seen.has(key)) {
      seen.add(key);
      distinct++;
    }
  }
  return { total, distinct, removable: total - distinct, sessions };
}

// Dedup + reindex + uuid-rewrite for ONE session, inside a single transaction. Returns per-session
// stats. Assumes FTS triggers are already dropped (caller rebuilds FTS once at the end).
function _dedupSession(db, ctmSessionId) {
  // Re-densify message_index: assign a unique NEGATIVE rank first (can't collide with the positive
  // survivors or with each other), then flip to a contiguous 0..N-1. Two statements avoid any
  // transient UNIQUE(ctm_session_id, message_index) violation mid-update.
  const toNegative = db.prepare(`
    WITH r AS (
      SELECT id, ROW_NUMBER() OVER (ORDER BY message_index, id) AS rn
        FROM session_message_rows WHERE ctm_session_id = @sid
    )
    UPDATE session_message_rows AS t
       SET message_index = -r.rn
      FROM r WHERE r.id = t.id AND t.ctm_session_id = @sid
  `);
  const toPositive = db.prepare(
    'UPDATE session_message_rows SET message_index = -message_index - 1 WHERE ctm_session_id = @sid AND message_index < 0'
  );
  const survivors = db.prepare(
    'SELECT id, role, timestamp, text, message_uuid FROM session_message_rows WHERE ctm_session_id = @sid'
  );
  const setUuid = db.prepare('UPDATE session_message_rows SET message_uuid = ? WHERE id = ?');

  return db.transaction((sid) => {
    const deleteIds = _duplicateRowIdsForSession(db, sid);
    const removed = _deleteIdsInBatches(db, deleteIds, 1000);
    if (removed > 0) {
      toNegative.run({ sid });
      toPositive.run({ sid });
    }
    // Rewrite synthesized uuids to the content scheme so future re-copies dedup against survivors.
    let uuidRewritten = 0;
    for (const row of survivors.all({ sid })) {
      if (PROVIDER_UUID_RE.test(String(row.message_uuid || ''))) continue; // keep native provider uuid
      const next = contentMessageUuid(row.role, row.timestamp, row.text);
      if (next !== row.message_uuid) { setUuid.run(next, row.id); uuidRewritten++; }
    }
    return { removed, uuidRewritten };
  })(ctmSessionId);
}

const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ONLINE dedup for ONE session, safe to run while CTM is live. Unlike _dedupSession it:
//   - keeps the FTS sync triggers in place (so concurrent CTM inserts stay indexed; the per-row
//     DELETE trigger keeps FTS consistent — no end-of-run rebuild needed),
//   - deletes in bounded BATCHES, each its own transaction, so the cross-process write lock is
//     released between batches and CTM's interactive writes interleave instead of freezing,
//   - never VACUUMs (that needs an exclusive lock). Row COUNT drops immediately (which is what the
//     OOM-prone materializers care about); the file shrinks on a later maintenance VACUUM.
// Idempotent: re-running finds nothing to delete. batchSize bounds the lock hold; sleepMs paces.
async function _dedupSessionOnline(db, ctmSessionId, { batchSize = 1000, sleepMs = 5 } = {}) {
  // Build the delete-set by STREAMING the session's rows (bounded memory: a Set of survivor keys
  // + the id list). The first row seen per (role,timestamp,text) survives; the rest are deleted.
  const seen = new Set();
  const deleteIds = [];
  const state = {};
  const rows = db.prepare(
    'SELECT id, role, timestamp, text FROM session_message_rows WHERE ctm_session_id = ? ORDER BY message_index, id'
  );
  for (const row of rows.iterate(ctmSessionId)) {
    const key = _dedupKey(row, state);
    if (seen.has(key)) deleteIds.push(row.id); else seen.add(key);
  }
  let removed = 0;
  if (deleteIds.length) {
    const delBatch = db.transaction((ids) => {
      const stmt = db.prepare(`DELETE FROM session_message_rows WHERE id IN (${ids.map(() => '?').join(',')})`);
      return stmt.run(...ids).changes;
    });
    for (let i = 0; i < deleteIds.length; i += batchSize) {
      removed += delBatch(deleteIds.slice(i, i + batchSize));
      await _sleep(sleepMs); // release the write lock so a live CTM interleaves
    }
    // Re-densify once (bounded: survivor count is small). Same negative-then-positive two-step.
    db.prepare(`
      WITH r AS (SELECT id, ROW_NUMBER() OVER (ORDER BY message_index, id) AS rn FROM session_message_rows WHERE ctm_session_id = @sid)
      UPDATE session_message_rows AS t SET message_index = -r.rn FROM r WHERE r.id = t.id AND t.ctm_session_id = @sid
    `).run({ sid: ctmSessionId });
    db.prepare('UPDATE session_message_rows SET message_index = -message_index - 1 WHERE ctm_session_id = @sid AND message_index < 0').run({ sid: ctmSessionId });
    await _sleep(sleepMs);
  }
  // Rewrite synthesized uuids to the content scheme (batched), skipping native provider uuids.
  let uuidRewritten = 0;
  const survivors = db.prepare('SELECT id, role, timestamp, text, message_uuid FROM session_message_rows WHERE ctm_session_id = ?').all(ctmSessionId);
  const setUuidBatch = db.transaction((updates) => {
    const stmt = db.prepare('UPDATE session_message_rows SET message_uuid = ? WHERE id = ?');
    for (const [uuid, id] of updates) stmt.run(uuid, id);
  });
  const pending = [];
  for (const row of survivors) {
    if (PROVIDER_UUID_RE.test(String(row.message_uuid || ''))) continue;
    const next = contentMessageUuid(row.role, row.timestamp, row.text);
    if (next !== row.message_uuid) pending.push([next, row.id]);
  }
  for (let i = 0; i < pending.length; i += batchSize) {
    setUuidBatch(pending.slice(i, i + batchSize));
    uuidRewritten += Math.min(batchSize, pending.length - i);
    await _sleep(sleepMs);
  }
  return { removed, uuidRewritten };
}

// ONLINE migration: no trigger drop, no VACUUM, batched — safe to run against a LIVE CTM. This is
// the variant shipped for other users' machines (bin --online). Returns the same summary shape.
async function dedupSessionMessageRowsOnline(db, options = {}) {
  if (!_hasTable(db, 'session_message_rows')) return { ok: false, reason: 'no-table' };
  const before = analyze(db);
  if (options.dryRun) return { ok: true, dryRun: true, before, after: null, removed: before.removable };
  const batchSize = Math.max(100, Number(options.batchSize) || 1000);
  const sleepMs = Math.max(0, Number(options.sleepMs ?? 5));
  const sessionIds = options.sessionId
    ? [options.sessionId]
    : db.prepare('SELECT DISTINCT ctm_session_id FROM session_message_rows').all().map(r => r.ctm_session_id);
  let removed = 0, uuidRewritten = 0, touched = 0, i = 0;
  for (const sid of sessionIds) {
    const r = await _dedupSessionOnline(db, sid, { batchSize, sleepMs });
    removed += r.removed; uuidRewritten += r.uuidRewritten;
    if (r.removed > 0) touched++;
    i++;
    if (typeof options.onProgress === 'function' && (i % 25 === 0 || i === sessionIds.length)) {
      options.onProgress({ processed: i, total: sessionIds.length, removed, uuidRewritten });
    }
  }
  const after = analyze(db);
  return { ok: true, online: true, before, after, removed, uuidRewritten, sessionsTouched: touched, sessionsScanned: sessionIds.length };
}

// Run the whole migration. options: { dryRun, sessionId, onProgress }. Returns summary stats.
// The caller owns backup + VACUUM (VACUUM cannot run inside a transaction and needs ~2x disk).
function dedupSessionMessageRows(db, options = {}) {
  if (!_hasTable(db, 'session_message_rows')) return { ok: false, reason: 'no-table' };
  const before = analyze(db);
  if (options.dryRun) return { ok: true, dryRun: true, before, after: null, removed: before.removable };

  const hasFts = _hasTable(db, 'session_message_rows_fts');
  // Drop the FTS sync triggers so 3M+ per-row DELETE trigger firings don't dominate; we rebuild the
  // external-content FTS index once at the end instead.
  if (hasFts) for (const t of FTS_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${t}`);

  const sessionIds = options.sessionId
    ? [options.sessionId]
    : db.prepare('SELECT DISTINCT ctm_session_id FROM session_message_rows').all().map(r => r.ctm_session_id);

  let removed = 0, uuidRewritten = 0, touched = 0, i = 0;
  for (const sid of sessionIds) {
    const r = _dedupSession(db, sid);
    removed += r.removed; uuidRewritten += r.uuidRewritten;
    if (r.removed > 0) touched++;
    i++;
    if (typeof options.onProgress === 'function' && (i % 50 === 0 || i === sessionIds.length)) {
      options.onProgress({ processed: i, total: sessionIds.length, removed, uuidRewritten });
    }
  }

  if (hasFts) {
    // Rebuild the external-content FTS index from the (now deduped) content table, then restore
    // the sync triggers (identical to db.js ensureSessionMessageRowsCanonicalColumns).
    db.exec("INSERT INTO session_message_rows_fts(session_message_rows_fts) VALUES('rebuild')");
    db.exec(`
      CREATE TRIGGER session_message_rows_ai AFTER INSERT ON session_message_rows BEGIN
        INSERT INTO session_message_rows_fts(rowid, text) VALUES (new.id, new.text);
      END;
      CREATE TRIGGER session_message_rows_ad AFTER DELETE ON session_message_rows BEGIN
        INSERT INTO session_message_rows_fts(session_message_rows_fts, rowid, text) VALUES('delete', old.id, old.text);
      END;
      CREATE TRIGGER session_message_rows_au AFTER UPDATE OF text ON session_message_rows BEGIN
        INSERT INTO session_message_rows_fts(session_message_rows_fts, rowid, text) VALUES('delete', old.id, old.text);
        INSERT INTO session_message_rows_fts(rowid, text) VALUES (new.id, new.text);
      END;
    `);
  }

  const after = analyze(db);
  return { ok: true, before, after, removed, uuidRewritten, sessionsTouched: touched, sessionsScanned: sessionIds.length };
}

module.exports = { dedupSessionMessageRows, dedupSessionMessageRowsOnline, analyze, isDedupDone, markDedupDone, DEDUP_VERSION };
