'use strict';

const { baseSourceId } = require('./transcript-source-identity');

/*
 * Part of the CTM main-loop / DB-lock "once-for-all" fix — the
 * deleteCtmSession hard case.
 *
 * Closes the crash-between-domains gap left by lib/delete-ctm-session-saga.js:
 * once CTM_DB_DOMAIN_SPLIT=1, deleteCtmSession commits the core-domain delete
 * (ctm_sessions + cascade) LAST and authoritatively — a session is "gone" the
 * instant that commits, even if the firehose/telemetry best-effort cleanup
 * steps never ran (process crash, transient error, or the write was already
 * in flight). Those orphaned rows are invisible to the app (nothing resolves
 * a session that isn't in core.db's ctm_sessions) but still occupy space and
 * would corrupt aggregate counts if left forever — this module finds and
 * deletes them.
 *
 * "Tombstoned" here means the SAME thing the resolution step says
 * it should mean: "core identity gone". Rather than depending on
 * lib/row-cursor-registry.js's in-memory tombstone map (which is a same-
 * process, non-durable optimization to stop a late cursor publish from
 * resurrecting a just-deleted session — it does not survive a restart, and a
 * restart is exactly the "crash between domains" scenario this reconciler
 * exists for), "tombstoned" is derived structurally: a firehose/telemetry row
 * is orphaned iff its ctm_session_id/session_id value is neither a live
 * ctm_sessions.id NOR a live agent_sessions.agent_session_id in core.db (the
 * same "sourceIds" union the saga computes at delete time — see
 * readAgentSourceIds in delete-ctm-session-saga.js). This is crash-safe and
 * idempotent by construction: it is a pure function of current table
 * contents, not of a marker that can be lost.
 *
 * No ATTACH (the "No ATTACH" rule — a shared lock across files would
 * defeat the split): live ids are read into a JS Set once per sweep tick from
 * core.db, then each firehose/telemetry table is scanned in its OWN file via
 * a bounded, indexed keyset page (`WHERE column > cursor ORDER BY column
 * LIMIT batchSize`) so a single tick never full-scans a multi-GB firehose
 * table. The keyset cursor advances every tick regardless of what it finds
 * and wraps to the start once a table is exhausted, so every distinct id in
 * every table is eventually visited — including ones that only become
 * orphaned after this reconciler has already passed them once.
 *
 * Gated + scheduled: only registered (see server.js) when
 * CTM_DB_DOMAIN_SPLIT=1 — with the flag off, deleteCtmSession is the single
 * original atomic transaction and leaves no orphans, so this sweep would
 * never find anything and is not scheduled at all ("the reconciler is a no-op / not scheduled"
 * when the flag is off).
 *
 * Grace-guard: a purely structural "id not live in
 * core" test cannot tell a genuine delete-orphan apart from a row that
 * exists briefly BEFORE its owning ctm_sessions/agent_sessions row commits
 * (an in-flight import — see conversation-import's write path, which can
 * write firehose rows ahead of the core session record in some orderings).
 * Sweeping on structural absence alone risks deleting a session that was
 * never deleted at all, just not-yet-fully-created.
 *
 * The fix: a row is only swept when it is BOTH structurally orphaned AND
 * covered by a DURABLE tombstone — lib/delete-ctm-session-saga.js's
 * deleteCoreDomainRows() writes one row per delete into core.db's
 * `ctm_session_tombstones` table, in the SAME transaction as the
 * authoritative ctm_sessions delete (see that module's header) — AND that
 * tombstone is older than CTM_TOMBSTONE_GRACE_MS (default
 * DEFAULT_GRACE_MS, 5 minutes). The grace window is slack for the case where
 * a firehose/telemetry write for a session is in flight at the exact moment
 * its tombstone appears (extremely unlikely given the saga's own ordering,
 * but the grace window costs nothing and removes any doubt). No tombstone at
 * all => never swept, no matter how long an id has been structurally absent
 * — that is exactly the in-flight-import case this guard exists to protect.
 */

const {
  FIREHOSE_SOURCE_TABLES,
  FIREHOSE_OWNER_ONLY_TABLE,
  FIREHOSE_V2_SESSION_TABLES,
  TELEMETRY_SOURCE_TABLES,
  CTM_SESSION_TOMBSTONES_TABLE,
} = require('./delete-ctm-session-saga');

// Tables this reconciler sweeps, as [domainLabel, table, idColumn] triples.
// Deliberately built from the SAME lists the saga uses (imported above, not
// re-declared) so the two can't silently drift apart.
const FIREHOSE_ORPHAN_TABLES = Object.freeze([
  ...FIREHOSE_SOURCE_TABLES,
  FIREHOSE_OWNER_ONLY_TABLE,
  ...FIREHOSE_V2_SESSION_TABLES,
  Object.freeze(['conversation_ingest_cursor_v2', 'source_id', Object.freeze([
    'claude:','codex:','openai:','gemini:','opencode:','cursor:','aider:','memda:',
  ])]),
]);
const TELEMETRY_ORPHAN_TABLES = Object.freeze([...TELEMETRY_SOURCE_TABLES]);

// Manual (non-trigger) contentless FTS tables that need a pre-delete subquery
// sweep, keyed by their content table — mirrors delete-ctm-session-saga.js's
// inline handling. session_message_rows_fts is trigger-maintained and needs
// no entry here.
const MANUAL_FTS_BY_CONTENT_TABLE = Object.freeze({
  session_messages: { fts: 'session_messages_fts', rowidExpr: 'id' },
  session_analyses: { fts: 'session_analyses_fts', rowidExpr: 'rowid' },
});

const DEFAULT_BATCH_SIZE = 200;
// sweepTombstoneOrphans used to run every table in `plan`
// as ONE synchronous call per coop-scheduler step; the scheduler's sliceBudgetMs:50/
// hardCeilingMs:250 cannot interrupt a single sync call, so a step could block the event loop
// for seconds (see ctm.log `eventloop-block-named` op=delete-session-tombstone-
// reconcile). budgetMs bounds the outer per-table loop directly: it stops between tables (each
// table is already one bounded page — see _sweepTable) once the budget is spent and returns
// hasMore:true, so the next scheduler tick resumes from the following table via the persisted
// table-rotation cursor below instead of re-running the whole plan.
const DEFAULT_BUDGET_MS = 40;
const TABLE_INDEX_CURSOR_KEY = '__tableIndex__';
// 5 minutes: comfortably longer than any realistic in-flight import write
// window, short enough that orphaned rows don't linger. Overridable via
// CTM_TOMBSTONE_GRACE_MS (read dynamically — see _resolveGraceMs — same
// live-read posture as domain-db-paths.js's isDomainSplitEnabled, so tests
// can flip it without a subprocess).
const DEFAULT_GRACE_MS = 300000;

function _tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(table);
}

function _resolveGraceMs(explicitMs) {
  if (Number.isFinite(explicitMs) && explicitMs >= 0) return explicitMs;
  const n = Number(process.env.CTM_TOMBSTONE_GRACE_MS);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_GRACE_MS;
}

// Reads every durable tombstone row from core.db's ctm_session_tombstones
// (written by lib/delete-ctm-session-saga.js's deleteCoreDomainRows, atomic
// with the ctm_sessions delete) and expands it into a Map keyed by EVERY id
// the tombstone covers (the ctm_session_id itself + every agent_session_id
// alias stored in its source_ids JSON column) -> deleted_at (ms). Orphaned
// firehose/telemetry rows can be keyed by either kind of id, so the sweep
// needs to resolve either one back to the same tombstone's deleted_at.
function readTombstones(coreDb) {
  const map = new Map(); // id -> deletedAtMs (earliest, if an id somehow appears in more than one tombstone)
  if (!_tableExists(coreDb, CTM_SESSION_TOMBSTONES_TABLE)) return map;
  const rows = coreDb.prepare(
    `SELECT ctm_session_id, source_ids, deleted_at FROM ${CTM_SESSION_TOMBSTONES_TABLE}`
  ).all();
  for (const row of rows) {
    let ids = [row.ctm_session_id];
    try {
      const parsed = JSON.parse(row.source_ids || '[]');
      if (Array.isArray(parsed) && parsed.length) ids = parsed;
    } catch { /* malformed source_ids — fall back to just the primary ctm_session_id */ }
    for (const rawId of ids) {
      if (!rawId) continue;
      const id = String(rawId);
      const existing = map.get(id);
      if (existing === undefined || row.deleted_at < existing) map.set(id, row.deleted_at);
    }
  }
  return map;
}

// Is `id` (a ctm_session_id, or one of the agent_session_id aliases that tombstone's
// source_ids carries) covered by a DURABLE delete tombstone? `readTombstones` above is the same
// expansion, but this is the single-id predicate a WRITE path can afford to call: transcript
// discovery (server/parts/16-recent-session.js#_handleClaudeWatcherNew) consults it so a session
// deleted while its transcript was deliberately KEPT -- a non-primary instance never moves files
// -- can never be re-created from that surviving file by a debounced watcher event. This is
// the write-side counterpart of the sweep above: the sweep deletes rows a late publish left behind,
// this refuses the late publish in the first place.
function isTombstoned(coreDb, id) {
  const key = String(id == null ? '' : id).trim();
  if (!key || !coreDb || !_tableExists(coreDb, CTM_SESSION_TOMBSTONES_TABLE)) return false;
  // The tombstone's own key: a session is never re-created under the id it was deleted with
  // (CTM session ids are never reused).
  try {
    if (coreDb.prepare(`SELECT 1 FROM ${CTM_SESSION_TOMBSTONES_TABLE} WHERE ctm_session_id = ?`).get(key)) return true;
    // A source id (agent_session_id) alias: a kept transcript named for the retired session's agent.
    // LIKE is only a cheap pre-filter; the parsed array is the authority, so a substring that is not
    // an exact id is never a false positive.
    const rows = coreDb.prepare(
      `SELECT source_ids FROM ${CTM_SESSION_TOMBSTONES_TABLE} WHERE source_ids LIKE ?`
    ).all(`%${key}%`);
    for (const row of rows) {
      try {
        const ids = JSON.parse(row.source_ids || '[]');
        if (Array.isArray(ids) && ids.some((value) => String(value) === key)) return true;
      } catch {
        /* expected: malformed source_ids -- that row still covers its own ctm_session_id above */
      }
    }
  } catch {
    /* expected: a database mid-migration / already closed -- "not tombstoned" is the only safe answer */
    return false;
  }
  return false;
}

function _resolveColumn(db, table, idColumn) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (cols.includes(idColumn)) return idColumn;
  if (cols.includes('session_id')) return 'session_id';
  return null;
}

// Union of live core.db identities: ctm_sessions.id (the canonical id) and
// agent_sessions.agent_session_id (firehose/telemetry rows are sometimes
// keyed by an agent-session alias — see delete-ctm-session-saga.js's
// readAgentSourceIds and db.js's original `sourceIds` comment).
function readLiveIds(coreDb) {
  const ids = new Set();
  if (_tableExists(coreDb, 'ctm_sessions')) {
    for (const row of coreDb.prepare('SELECT id FROM ctm_sessions').all()) {
      if (row.id) ids.add(String(row.id));
    }
  }
  if (_tableExists(coreDb, 'agent_sessions')) {
    for (const row of coreDb.prepare(
      "SELECT agent_session_id FROM agent_sessions WHERE agent_session_id IS NOT NULL AND agent_session_id != ''"
    ).all()) {
      if (row.agent_session_id) ids.add(String(row.agent_session_id));
    }
  }
  return ids;
}

function _deleteOrphanRows(db, table, column, orphanIds) {
  const ph = orphanIds.map(() => '?').join(', ');
  const txn = db.transaction(() => {
    const manualFts = MANUAL_FTS_BY_CONTENT_TABLE[table];
    if (manualFts && _tableExists(db, manualFts.fts)) {
      db.prepare(
        `DELETE FROM ${manualFts.fts} WHERE rowid IN (SELECT ${manualFts.rowidExpr} FROM ${table} WHERE ${column} IN (${ph}))`
      ).run(...orphanIds);
    }
    return db.prepare(`DELETE FROM ${table} WHERE ${column} IN (${ph})`).run(...orphanIds).changes;
  });
  return txn();
}

// One bounded tick over a single table. `cursors` is a Map the caller owns
// and passes back in on every call (keyed internally by `${table}:${column}`)
// so keyset progress survives across ticks/calls.
//
// Grace-guard: a structurally-orphaned id is only added to
// `orphanIds` (i.e. actually deleted) when it is ALSO present in `tombstones`
// (durable — see readTombstones above) AND that tombstone is older than
// `graceMs`. A structurally-orphaned id with NO tombstone at all is left
// alone entirely — it is presumed to be an in-flight import row, not a
// delete-orphan — and will be re-checked on a future tick once the cursor
// wraps back around to it (never lost, just deferred).
function _sweepTable(db, table, idColumn, liveIds, { batchSize, cursors, tombstones, graceMs, now, identityPrefix = '' }) {
  if (!_tableExists(db, table)) return { scanned: 0, deleted: 0, hasMore: false };
  const column = _resolveColumn(db, table, idColumn);
  if (!column) return { scanned: 0, deleted: 0, hasMore: false };

  const cursorKey = `${table}:${column}`;
  const lastId = cursors.get(cursorKey) || '';
  const rows = db.prepare(
    `SELECT DISTINCT ${column} AS id FROM ${table} WHERE ${column} > ? ORDER BY ${column} LIMIT ?`
  ).all(lastId, batchSize);

  let nextCursor = lastId;
  const orphanIds = [];
  for (const row of rows) {
    const storedId = String(row.id || '');
    if (storedId > nextCursor) nextCursor = storedId;
    if (!storedId) continue;
    const prefixes = Array.isArray(identityPrefix) ? identityPrefix : [identityPrefix];
    const matchedPrefix = prefixes.find((prefix) => prefix && storedId.startsWith(prefix)) || '';
    const id = baseSourceId(matchedPrefix ? storedId.slice(matchedPrefix.length) : storedId);
    if (!id || liveIds.has(id)) continue; // not orphaned at all
    const tombstonedAt = tombstones.get(id);
    if (tombstonedAt === undefined) continue; // structurally orphaned, never tombstoned -> presumed in-flight, leave it
    if (now - tombstonedAt < graceMs) continue; // tombstoned, but still within the grace window
    orphanIds.push(storedId);
  }
  const filledPage = rows.length >= batchSize;
  cursors.set(cursorKey, filledPage ? nextCursor : ''); // wrap to start once exhausted

  const deleted = orphanIds.length ? _deleteOrphanRows(db, table, column, orphanIds) : 0;
  return { scanned: rows.length, deleted, hasMore: filledPage };
}

// Runs one bounded sweep tick across every firehose/telemetry table.
// Idempotent: once every orphan has been swept, further calls find nothing
// left to delete (deleted === 0) regardless of how many times it is called.
// Returns { scanned, deleted, deletedTables, hasMore, cursors } — `cursors`
// is the same Map instance passed in (or a fresh one if omitted), so the
// caller can hold onto it and pass it into the next tick.
//
// `graceMs` (default CTM_TOMBSTONE_GRACE_MS env / DEFAULT_GRACE_MS) and `now`
// (default Date.now(), overridable for deterministic tests) govern the
// grace-guard — see _sweepTable's doc comment and readTombstones above.
function sweepTombstoneOrphans({
  core,
  firehose,
  telemetry,
  batchSize = DEFAULT_BATCH_SIZE,
  cursors = new Map(),
  graceMs,
  now = Date.now(),
  budgetMs = DEFAULT_BUDGET_MS,
  nowFn = Date.now,
} = {}) {
  if (!core) throw new Error('tombstone-orphan-reconciler: core handle is required');
  const liveIds = readLiveIds(core);
  const tombstones = readTombstones(core);
  const effectiveGraceMs = _resolveGraceMs(graceMs);

  const plan = [
    ...(firehose ? FIREHOSE_ORPHAN_TABLES.map(([table, col, identityPrefix]) => ({
      db: firehose, table, col, identityPrefix,
    })) : []),
    ...(telemetry ? TELEMETRY_ORPHAN_TABLES.map(([table, col]) => ({ db: telemetry, table, col })) : []),
  ];

  let scanned = 0;
  let deleted = 0;
  let hasMore = false;
  const deletedTables = [];
  const planLen = plan.length;
  if (planLen) {
    const startIndex = Number(cursors.get(TABLE_INDEX_CURSOR_KEY)) || 0;
    const deadline = nowFn() + Math.max(0, Number(budgetMs) || 0);
    let i = startIndex % planLen;
    let processed = 0;
    for (; processed < planLen; processed++) {
      if (processed > 0 && nowFn() >= deadline) { hasMore = true; break; }
      const { db, table, col, identityPrefix } = plan[i];
      const result = _sweepTable(db, table, col, liveIds, {
        batchSize, cursors, tombstones, graceMs: effectiveGraceMs, now, identityPrefix,
      });
      scanned += result.scanned;
      deleted += result.deleted;
      if (result.deleted > 0) deletedTables.push(table);
      if (result.hasMore) hasMore = true;
      i = (i + 1) % planLen;
    }
    cursors.set(TABLE_INDEX_CURSOR_KEY, i);
  }

  return { scanned, deleted, deletedTables, hasMore, cursors };
}

// Convenience for tests/callers that want to run the sweep to convergence
// (no more orphans found) in one call, bounded by `maxTicks` so a bug can
// never spin forever. Not used by the production coop-scheduler wiring
// (which intentionally does one bounded tick per interval — see server.js).
function sweepUntilConverged(options = {}, { maxTicks = 50 } = {}) {
  let cursors = options.cursors || new Map();
  let totalDeleted = 0;
  let totalScanned = 0;
  let ticks = 0;
  for (; ticks < maxTicks; ticks++) {
    const result = sweepTombstoneOrphans({ ...options, cursors });
    cursors = result.cursors;
    totalDeleted += result.deleted;
    totalScanned += result.scanned;
    if (!result.hasMore && result.deleted === 0) { ticks += 1; break; }
  }
  return { deleted: totalDeleted, scanned: totalScanned, ticks, cursors };
}

module.exports = {
  FIREHOSE_ORPHAN_TABLES,
  TELEMETRY_ORPHAN_TABLES,
  DEFAULT_GRACE_MS,
  readLiveIds,
  readTombstones,
  isTombstoned,
  sweepTombstoneOrphans,
  sweepUntilConverged,
};
