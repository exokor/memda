'use strict';

const { cursorSourceIdsFor } = require('./transcript-source-identity');
// The ONE clock: the group tombstone below is stamped through the same pure
// module the store writes with, so there is a single implementation of the format and the ordering.
const { createHlc, compareHlc } = require('./session-group-merge');
const { recordProjectionDeletes } = require('./conversation-projection-deletes');

/*
 * Part of the CTM main-loop / DB-lock "once-for-all" fix — the
 * deleteCtmSession hard case.
 *
 * db.js's deleteCtmSession (CROSS_DOMAIN_OPS.deleteCtmSession in
 * lib/db-domains.js) is today one `d.transaction()` deleting rows across all
 * three future write-domains in a single physical file. Once the domains are
 * split into separate files, a cross-file transaction is not atomic (WAL mode),
 * so this module gives db.js a SAGA it can run instead,
 * ONLY when CTM_DB_DOMAIN_SPLIT=1:
 *
 *   1. read the session's source ids (agent_sessions, core) — pure read
 *   2. best-effort delete firehose rows (own transaction, own file)
 *   3. best-effort delete telemetry rows (own transaction, own file)
 *   4. delete core rows LAST (own transaction, own file) — this is the
 *      authoritative "session is gone" commit; every read anywhere in the
 *      app resolves session existence off ctm_sessions (core), so once step 4
 *      commits the session is invisible even if steps 2/3 partially failed.
 *   5. tombstone the ids (existing rowCursorRegistry hook) so a late-arriving
 *      publish can't resurrect a cursor for a session that is already gone.
 *
 * The flag-OFF path in db.js is a completely separate, UNTOUCHED copy of the
 * original single-transaction code — this module is never imported by it.
 * Parity between the two paths is a test obligation
 * (tests/delete-ctm-session-saga.test.js), not a code-sharing one: keeping
 * flag-off literally byte-identical to the pre-split code is more important than
 * DRY here, because a delete path is not the place to risk a refactor
 * introducing a subtle divergence in what gets deleted.
 *
 * Crash-between-domains gap: if the process dies after step 4 commits but
 * before/during steps 2-3, or if a best-effort step 2/3 failure is swallowed,
 * firehose/telemetry rows for a gone session are orphaned. That gap is closed
 * by lib/tombstone-orphan-reconciler.js, a background sweep that finds rows
 * whose ctm_session_id (or agent_session_id) is no longer live in core.db and
 * deletes them in bounded batches — see that module's header.
 *
 * Addition — durable tombstone + grace-guard: a
 * PURELY structural "id not live in core" test can't tell a genuine
 * delete-orphan apart from a row that exists BRIEFLY before its
 * ctm_sessions/agent_sessions row commits (an in-flight import). To make
 * that distinction, step 4 (deleteCoreDomainRows below) ALSO writes a durable
 * row into `ctm_session_tombstones` (core.db) — in the SAME transaction as
 * the ctm_sessions delete, so the tombstone can never be observed without the
 * delete having actually committed, and vice versa. The reconciler then only
 * sweeps an id that is (a) structurally orphaned, (b) present in this
 * tombstone table, AND (c) tombstoned longer ago than a grace window — see
 * lib/tombstone-orphan-reconciler.js's readTombstones()/CTM_TOMBSTONE_GRACE_MS.
 */

// --- table lists -----------------------------------------------------------
// The exact tables/columns db.js's deleteCtmSession touches: since the
// flag-off path consumes CORE_CLEANUP_TABLES from here instead of keeping its own
// copy (the older `ctmOnlyCleanupTables` array), so this list is the single source
// and the two paths cannot drift. Column is the PREFERRED column name;
// `_resolveColumn` falls back to `session_id` if the table doesn't have it, exactly
// like the original code.

// core — deleted BEFORE the ctm_sessions row itself (which cascades to
// agent_sessions / session_model_preferences / session_surface_preferences —
// all core, all FK ON DELETE CASCADE, all in the same file/transaction).
// `scrollback_log` was dropped in schema v10; kept here (guarded by an
// existence check downstream) so the list stays a faithful record of what the
// original pre-split cleanup covered.
const CORE_CLEANUP_TABLES = Object.freeze([
  Object.freeze(['startup_tasks', 'ctm_session_id']),
  Object.freeze(['scrollback_log', 'ctm_session_id']),
  Object.freeze(['prompt_queues', 'ctm_session_id']),
  Object.freeze(['runtime_tasks', 'ctm_session_id']),
  Object.freeze(['session_subagent_pick_launch', 'ctm_session_id']),
  // The durable launch-generation counter is session-scoped control state (no FK
  // because an id is reserved before the session row exists), so retirement must remove it
  // — unlike coding_session_model_state/agent_sessions it is NOT reached by cascade.
  Object.freeze(['coding_session_launch_generations', 'ctm_session_id']),
  // The lead's edit paths are session-scoped control state (no FK), so retiring
  // the session must sweep them — db.js's deleteCtmSession consumes this same list.
  Object.freeze(['session_edit_paths', 'ctm_session_id']),
  // The turn-route
  // ledger is session-scoped observation (PRIMARY KEY (session_id, prompt_id), no FK), so retiring
  // the session must sweep it — a dead id must not keep answering listTurnRoutes. It is named here
  // AND in FIREHOSE_SOURCE_TABLES because the two delete paths read different lists against
  // different files: with the domain split OFF (one file) this list IS the firehose cleanup, so the
  // entry above covers that path; with the split ON (the default) this list is applied to core.db,
  // where `turn_routes` does not exist (guarded no-op), and the FIREHOSE_SOURCE_TABLES entry is what
  // removes the rows from the base task-manager.db file. See lib/db-domain-tables.js's turn_routes row.
  Object.freeze(['turn_routes', 'session_id']),
  // The injection ledger is the
  // same shape as the turn-route ledger above — session-scoped observation (PRIMARY KEY receipt_id,
  // `session_id` NOT NULL, no FK) — so retiring the session must sweep it too, or a dead id keeps
  // answering a ledger read. Named in BOTH lists for the same reason: with the domain split OFF (one
  // file) this list IS the firehose cleanup, and with the split ON this list is applied to core.db
  // (guarded no-op) while the FIREHOSE_SOURCE_TABLES entry below removes the rows from the base
  // task-manager.db file. See lib/db-domain-tables.js's memory_injections row.
  Object.freeze(['memory_injections', 'session_id']),
  // A program membership is keyed by the
  // session itself (PRIMARY KEY ctm_session_id, no FK), so retiring the session must sweep it —
  // otherwise a dead id keeps answering `program_board`/`program_report`. The other five program
  // tables are program-scoped (they merely reference a session id) and are deliberately NOT swept
  // here: a lane outlives the session that worked it.
  Object.freeze(['program_members', 'ctm_session_id']),
  // The prompt-origin journal and its
  // per-provider-lifetime coverage ledger are keyed by the session itself (PRIMARY KEY
  // ctm_session_id[/provider/generation], no FK), so retiring the session must sweep them — a
  // surviving journal row would keep answering "this prompt had an owner" for a deleted session.
  // db.js's flag-off deleteCtmSession consumes this same list, so both paths stay in step.
  Object.freeze(['ctm_prompt_origins', 'ctm_session_id']),
  Object.freeze(['ctm_prompt_origin_coverage', 'ctm_session_id']),
  // The prompt
  // provenance table is keyed by the session itself (no FK), so retiring the session must sweep it —
  // a surviving row would keep answering "this prompt came from the owner's web tab" for a deleted
  // session. db.js's flag-off deleteCtmSession consumes this same list, so both paths stay in step.
  Object.freeze(['ctm_prompt_provenance', 'ctm_session_id']),
  // The member-side claim has the same shape (ctm_session_id PRIMARY KEY, no
  // FK) — a retired session must not keep answering programContextFor with a live claim.
  Object.freeze(['program_member_claims', 'ctm_session_id']),
  // A session-group membership is keyed by
  // the session itself (PRIMARY KEY (machine, ctm_session_id), no FK), so retiring the session must
  // remove the row — a dead id must not keep a group non-empty. The group the row left is then
  // tombstoned in the SAME transaction by _tombstoneEmptiedGroups() below: never a hard DELETE,
  // so a replayed add whose stamp sorts above deleted_hlc can still resurrect the group.
  Object.freeze(['session_group_members', 'ctm_session_id']),
  // The workspace-activity
  // state (migration v38-session-workspace-activity.js; lib/storage/session-workspace-activity-store.js)
  // is keyed by the CTM session itself (PRIMARY KEY session_id, no FK) and was never swept — a deleted
  // session left its row behind. Safe to sweep: every store write first reads the prior row and returns
  // `epoch_not_started` (accepted:false) when it is absent (packages/shared/storage/session-workspace-activity.js
  // revalidateWorkspaceSelection/bindWorkspaceActivitySource, and the store's apply path), so removing it
  // is the STRONGEST form of the epoch fence — a late callback finds no row and is rejected, never
  // resurrecting a row for a torn-down session. CTM session ids are never reused.
  Object.freeze(['session_workspace_activity', 'session_id']),
  // scrollback_identity (db/parts/12-run-migrations.js, core) protects restore against
  // cross-session content and is keyed by ctm_session_id (PRIMARY KEY, no FK). It was swept only at
  // boot (db/parts/25-get-session-3.js's cleanupOrphanScrollbackIdentities), so a deleted session kept
  // its row until the next restart. Same core file as ctm_sessions, no cascade reaches it, so the
  // explicit list is the only thing that retires it.
  Object.freeze(['scrollback_identity', 'ctm_session_id']),
]);

// firehose — deleted by sourceIds (ctmSessionId + every agent_session_id
// under it), matching the original's `cleanupBySource`. transcript_files is
// handled separately below (matched by ctmSessionId ONLY — "ownership is
// canonical", see db.js's original comment — never by an agent-id alias).
const FIREHOSE_SOURCE_TABLES = Object.freeze([
  Object.freeze(['session_message_rows', 'ctm_session_id']),
  Object.freeze(['session_messages', 'ctm_session_id']),
  Object.freeze(['session_message_rows_generations', 'ctm_session_id']),
  Object.freeze(['memda_history_projection_manifests', 'ctm_session_id']),
  Object.freeze(['transcript_events', 'ctm_session_id']),
  Object.freeze(['transcript_row_backfill_cursors', 'ctm_session_id']),
  // The turn-route ledger lives in the FIREHOSE file (lib/db-domain-tables.js classifies
  // `turn_routes` 'firehose' — the base task-manager.db), so with the domain split ON this is the
  // list that actually reaches it; `session_id` is the CTM session id the rows are keyed by, which
  // is `sourceIds[0]`. Riding this list (rather than a list of its own) also puts the ledger on
  // lib/tombstone-orphan-reconciler.js's sweep plan, so a write in flight across the delete is
  // retired by the backstop instead of lingering forever. The CORE_CLEANUP_TABLES entry beside
  // session_edit_paths covers the split-OFF (single-file) path.
  Object.freeze(['turn_routes', 'session_id']),
  // The injection ledger lives in the SAME firehose file (lib/db-domain-tables.js
  // classifies `memory_injections` 'firehose'), so with the domain split ON this is the list that
  // actually reaches it; `session_id` is the CTM session id the rows are keyed by, which is
  // `sourceIds[0]`. Riding this list also puts the ledger on lib/tombstone-orphan-reconciler.js's
  // sweep plan, so a write in flight across the delete is retired by the backstop. The
  // CORE_CLEANUP_TABLES entry above covers the split-OFF (single-file) path.
  Object.freeze(['memory_injections', 'session_id']),
]);
const FIREHOSE_OWNER_ONLY_TABLE = Object.freeze(['transcript_files', 'ctm_session_id']);
// Canonical conversation-v2 and cutover state are co-located with firehose so
// activation is one atomic SQLite transaction. Delete dependent rows before
// their text/cutover roots; source cursors use the explicit `memda:<session>`
// identity rather than a session_id column.
const FIREHOSE_V2_SESSION_TABLES = Object.freeze([
  Object.freeze(['conversation_projection_outbox_v2', 'session_id']),
  Object.freeze(['conversation_turn_index_v2', 'session_id']),
  Object.freeze(['conversation_item_placement_v2', 'session_id']),
  Object.freeze(['conversation_text_items_v2', 'session_id']),
  Object.freeze(['conversation_session_generation_v2', 'session_id']),
  Object.freeze(['conversation_import_stage_v2', 'session_id']),
  Object.freeze(['conversation_session_cutover_v2', 'session_id']),
]);

// telemetry — deleted by sourceIds, matching the original's `cleanupBySource`.
const TELEMETRY_SOURCE_TABLES = Object.freeze([
  Object.freeze(['session_analyses', 'ctm_session_id']),
]);

// core — durable crash-safe delete tombstone (see module
// header). Table name is written LITERALLY (not interpolated) in the CREATE
// TABLE statement below so tests/domain-tagging-gate.test.js's regex-based
// schema scan can see it — lib/db-domains.js's TABLE_DOMAINS classifies it
// 'core' and lib/db-domains.js's SCHEMA_SOURCE_FILES lists this file.
const CTM_SESSION_TOMBSTONES_TABLE = 'ctm_session_tombstones';

function _ensureTombstoneTable(coreDb) {
  coreDb.exec(`
    CREATE TABLE IF NOT EXISTS ctm_session_tombstones (
      ctm_session_id TEXT PRIMARY KEY,
      source_ids TEXT NOT NULL DEFAULT '[]',
      deleted_at INTEGER NOT NULL
    )
  `);
}

// --- shared sqlite helpers (mirrors db.js's own inline logic exactly) ------

function _sqlPlaceholders(count) {
  return Array.from({ length: count }, () => '?').join(', ');
}

function _tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(table);
}

function _resolveColumn(db, table, idColumn) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (cols.includes(idColumn)) return idColumn;
  if (cols.includes('session_id')) return 'session_id';
  return null;
}

function _deleteByEquals(db, table, idColumn, value) {
  if (!_tableExists(db, table)) return 0;
  const column = _resolveColumn(db, table, idColumn);
  if (!column) return 0;
  return db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(value).changes;
}

function _deleteByIn(db, table, idColumn, values) {
  if (!values.length || !_tableExists(db, table)) return 0;
  const column = _resolveColumn(db, table, idColumn);
  if (!column) return 0;
  const ph = _sqlPlaceholders(values.length);
  return db.prepare(`DELETE FROM ${table} WHERE ${column} IN (${ph})`).run(...values).changes;
}

// --- per-domain steps --------------------------------------------------

// Pure read, core domain: the set of ids that "belong to" ctmSessionId
// (itself + every agent_session_id under it) plus the jsonl paths callers
// need for on-disk cleanup. Must run BEFORE any deletes — firehose/telemetry
// cleanup needs sourceIds, and once the core delete (step 4) runs,
// agent_sessions rows are gone (cascade).
function readAgentSourceIds(coreDb, ctmSessionId) {
  const agentRows = _tableExists(coreDb, 'agent_sessions')
    ? coreDb.prepare('SELECT agent_session_id, jsonl_path FROM agent_sessions WHERE ctm_session_id = ?').all(ctmSessionId)
    : [];
  const sourceIds = [ctmSessionId, ...agentRows.map((r) => r.agent_session_id).filter(Boolean)]
    .filter((value, index, arr) => value && arr.indexOf(value) === index);
  const jsonlPaths = agentRows.map((r) => r.jsonl_path).filter(Boolean);
  return { agentRows, sourceIds, jsonlPaths };
}

// Best-effort, own transaction, firehose file only.
function deleteFirehoseDomainRows(firehoseDb, ctmSessionId, sourceIds) {
  const txn = firehoseDb.transaction(() => {
    let deleted = 0;
    if (sourceIds.length) {
      const ph = _sqlPlaceholders(sourceIds.length);
      // Manual (non-trigger) contentless FTS: must clear before deleting the
      // content rows, exactly like the original — session_message_rows_fts is
      // trigger-maintained (AFTER DELETE on session_message_rows) so it needs
      // no manual step here.
      if (_tableExists(firehoseDb, 'session_messages') && _tableExists(firehoseDb, 'session_messages_fts')) {
        firehoseDb.prepare(
          `DELETE FROM session_messages_fts WHERE rowid IN (SELECT id FROM session_messages WHERE ctm_session_id IN (${ph}))`
        ).run(...sourceIds);
      }
      for (const [table, idColumn] of FIREHOSE_SOURCE_TABLES) {
        deleted += _deleteByIn(firehoseDb, table, idColumn, sourceIds);
      }
    }
    const [table, idColumn] = FIREHOSE_OWNER_ONLY_TABLE;
    deleted += _deleteByEquals(firehoseDb, table, idColumn, ctmSessionId);
    // The v2 deletes below remove the
    // session's outbox rows, so the change feed must FIRST learn the whole session
    // is gone (stable_key NULL = every row of the session) — same transaction,
    // before the deletes, best-effort when the table is absent (pre-v36 fixture).
    if (_tableExists(firehoseDb, 'conversation_projection_deletes_v2')) {
      recordProjectionDeletes(firehoseDb, { sessionId: ctmSessionId, stableKeys: null });
    }
    for (const [v2Table, v2IdColumn] of FIREHOSE_V2_SESSION_TABLES) {
      deleted += _deleteByEquals(firehoseDb, v2Table, v2IdColumn, ctmSessionId);
    }
    const cursorSourceIds = new Set([`memda:${ctmSessionId}`]);
    for (const sourceId of sourceIds) {
      for (const provider of ['claude','codex','openai','gemini','opencode','cursor','aider','memda']) {
        for (const id of cursorSourceIdsFor(provider, sourceId)) cursorSourceIds.add(id);
      }
    }
    deleted += _deleteByIn(
      firehoseDb,
      'conversation_ingest_cursor_v2',
      'source_id',
      [...cursorSourceIds],
    );
    return deleted;
  });
  return txn();
}

// Best-effort, own transaction, telemetry file only.
function deleteTelemetryDomainRows(telemetryDb, ctmSessionId, sourceIds) {
  const txn = telemetryDb.transaction(() => {
    let deleted = 0;
    if (sourceIds.length) {
      const ph = _sqlPlaceholders(sourceIds.length);
      if (_tableExists(telemetryDb, 'session_analyses') && _tableExists(telemetryDb, 'session_analyses_fts')) {
        telemetryDb.prepare(
          `DELETE FROM session_analyses_fts WHERE rowid IN (SELECT rowid FROM session_analyses WHERE ctm_session_id IN (${ph}))`
        ).run(...sourceIds);
      }
      for (const [table, idColumn] of TELEMETRY_SOURCE_TABLES) {
        deleted += _deleteByIn(telemetryDb, table, idColumn, sourceIds);
      }
    }
    return deleted;
  });
  return txn();
}

// Authoritative, own transaction, core file only. Deleting ctm_sessions
// cascades (ON DELETE CASCADE, all intra-core) to agent_sessions,
// session_model_preferences and session_surface_preferences.
//
// `sourceIds` (ctmSessionId + every agent_session_id under it — the SAME set
// readAgentSourceIds computes) defaults to `[ctmSessionId]` when the caller
// doesn't have it handy; it is stored verbatim in the tombstone row so the
// reconciler can match orphaned rows keyed by either the ctm id or an
// agent-id alias against the same tombstone.
// --- session groups ------------

/**
 * Every session-group stamp this replica holds right now, sorted: the group registers (`name_hlc`,
 * `pinned_hlc`, `deleted_hlc`) and the member rows (`hlc`). The caller reads this at the START of the
 * delete transaction — the member rows it is about to drop are still there — so the tombstone minted
 * from it sorts above the row it replaces as well as above everything else. A read that
 * fails — a database mid-migration without the table or the column — is simply not observed: the ensure
 * step owns schema, and the clock still carries the wall clock.
 * @param {object} coreDb
 * @returns {string[]} stamps in ascending order, '' values dropped
 */
function _groupStampsForObserve(coreDb) {
  const readMax = (sql) => {
    try {
      const row = coreDb.prepare(sql).get();
      return row && row.m ? String(row.m) : '';
    } catch {
      /* expected: no such table/column on a database the ensure step has not reached yet */
      return '';
    }
  };
  return [
    readMax("SELECT MAX(COALESCE(name_hlc, ''), COALESCE(pinned_hlc, ''), COALESCE(deleted_hlc, '')) AS m FROM session_groups"),
    readMax("SELECT MAX(COALESCE(hlc, '')) AS m FROM session_group_members"),
  ].filter(Boolean).sort(compareHlc);
}

/**
 * The tombstone stamp, STRICTLY above every stamp handed in by the ONE clock (lib/session-group-merge.js)
 * observes them and is then read, so there is one format and one ordering in the codebase — no second
 * implementation of the HLC in the saga.
 * @param {string[]} observedStamps
 * @param {string} instanceId absolute instance id, or the 'local' fallback of a bare fixture
 * @returns {string} the stamp `UPDATE session_groups … deleted_hlc = ?` writes
 */
function _nextGroupStamp(observedStamps, instanceId) {
  const clock = createHlc({ instanceId, nowMs: () => Date.now() });
  for (const observed of observedStamps) clock.observe(observed);
  return clock.now();
}

/**
 * Tombstone every group this replica now holds no member of. Called INSIDE deleteCoreDomainRows' own
 * transaction, immediately after CORE_CLEANUP_TABLES removed the retiring session's member rows, so a
 * group can never be observed as empty-but-live. It is an UPDATE, not a DELETE: the row is the
 * tombstone a peer's later add compares against (`hlc > deleted_hlc` makes the group live again).
 *
 * The stamp is minted with the LOCAL instance id read from `instance_identity` (the row db.js's boot mint
 * writes) — the same source lib/api/session-groups.js uses, falling back to the literal 'local'
 * only on a database that has no identity row at all (a bare fixture). The instance id is the tie-break
 * suffix of the stamp, so a fixture-local string is harmless: every real writer's stamp carries its own.
 *
 * Durability: the stamp is NOT just `Date.now()` — it is minted through the session-group-merge
 * clock from the stamps read at the START of this transaction (`_groupStampsForObserve`, passed in by the
 * caller), so a machine whose wall clock is behind a stamp it already stored (NTP step back, VM restore, a
 * replayed vNN migration) still writes a tombstone that beats its own older row instead of losing to it.
 * @param {object} coreDb
 * @param {string[]} [observedGroupStamps] stamps read before the member rows were removed
 */
function _tombstoneEmptiedGroups(coreDb, observedGroupStamps = []) {
  if (!_tableExists(coreDb, 'session_groups') || !_tableExists(coreDb, 'session_group_members')) return 0;
  let instanceId = 'local';
  try {
    const row = coreDb.prepare('SELECT instance_id FROM instance_identity LIMIT 1').get();
    if (row && row.instance_id) instanceId = String(row.instance_id);
  } catch {
    /* expected: a database without the identity table keeps the 'local' tie-break suffix */
  }
  const stamp = _nextGroupStamp(observedGroupStamps, instanceId);
  const result = coreDb.prepare(`
    UPDATE session_groups SET deleted = 1, deleted_hlc = ?
    WHERE deleted = 0
      AND id NOT IN (SELECT group_id FROM session_group_members WHERE group_id IS NOT NULL)
  `).run(stamp);
  return result.changes;
}

// Authoritative, own transaction, core file only. Deleting ctm_sessions
// cascades (ON DELETE CASCADE, all intra-core) to agent_sessions,
// session_model_preferences and session_surface_preferences.
//
// `sourceIds` (ctmSessionId + every agent_session_id under it — the SAME set
// readAgentSourceIds computes) defaults to `[ctmSessionId]` when the caller
// doesn't have it handy; it is stored verbatim in the tombstone row so the
// reconciler can match orphaned rows keyed by either the ctm id or an
// agent-id alias against the same tombstone.
function deleteCoreDomainRows(coreDb, ctmSessionId, sourceIds = [ctmSessionId]) {
  const txn = coreDb.transaction(() => {
    let deleted = 0;
    // Read the group stamps BEFORE the cleanup tables run: the member row this delete removes is itself
    // part of what the tombstone below has to sort above.
    const observedGroupStamps = _groupStampsForObserve(coreDb);
    for (const [table, idColumn] of CORE_CLEANUP_TABLES) {
      deleted += _deleteByEquals(coreDb, table, idColumn, ctmSessionId);
    }
    // The member row just removed may have emptied a group. Same transaction as the delete that
    // emptied it, and a tombstone (never a DELETE) — see the helper.
    _tombstoneEmptiedGroups(coreDb, observedGroupStamps);
    deleted += _deleteByEquals(coreDb, 'delegate_pref_mirror', 'scope_key', `session:${ctmSessionId}`);
    const result = coreDb.prepare('DELETE FROM ctm_sessions WHERE id = ?').run(ctmSessionId);
    deleted += result.changes;
    const ctmSessionDeleted = result.changes > 0;
    if (ctmSessionDeleted) {
      // Durable crash-safe signal for lib/tombstone-orphan-reconciler.js's
      // grace-guard — written in the SAME transaction as the authoritative
      // ctm_sessions delete above, so a reconciler sweep can never observe
      // "core identity gone" without also being able to observe "durably
      // tombstoned" (both commit together, or neither does).
      _ensureTombstoneTable(coreDb);
      coreDb.prepare(`
        INSERT INTO ctm_session_tombstones (ctm_session_id, source_ids, deleted_at)
        VALUES (?, ?, ?)
        ON CONFLICT(ctm_session_id) DO UPDATE SET
          source_ids = excluded.source_ids,
          deleted_at = excluded.deleted_at
      `).run(ctmSessionId, JSON.stringify(sourceIds || [ctmSessionId]), Date.now());
    }
    return { deleted, ctmSessionDeleted };
  });
  return txn();
}

// --- orchestrator -----------------------------------------------------------

// Runs the full saga. `core`/`firehose`/`telemetry` are already-open db
// handles for each domain (may all be the SAME handle in a test/degenerate
// case — the three steps still commit as three separate transactions, which
// is the whole point: no cross-file transaction). `tombstone(ctmSessionId,
// sourceIds)` is optional (defaults to a no-op) so callers can pass
// rowCursorRegistry.tombstoneForCtmSession without this module depending on
// it directly. `onDomainError(domain, err)` is called (not thrown) for a
// firehose/telemetry failure — best-effort; the reconciler
// closes the gap later. A core-domain failure DOES throw: it is the
// authoritative step and must not fail silently.
function runDeleteCtmSessionSaga({
  core,
  firehose,
  telemetry,
  ctmSessionId,
  tombstone,
  onDomainError,
} = {}) {
  if (!core) throw new Error('delete-ctm-session-saga: core handle is required');
  if (!firehose) throw new Error('delete-ctm-session-saga: firehose handle is required');
  if (!telemetry) throw new Error('delete-ctm-session-saga: telemetry handle is required');
  const id = String(ctmSessionId || '').trim();
  if (!id) throw new Error('delete-ctm-session-saga: ctmSessionId is required');

  const { sourceIds, jsonlPaths } = readAgentSourceIds(core, id);

  try {
    deleteFirehoseDomainRows(firehose, id, sourceIds);
  } catch (err) {
    if (typeof onDomainError === 'function') onDomainError('firehose', err);
    else console.error(`[delete-ctm-session-saga] firehose cleanup failed for ${id} (best-effort, reconciler will sweep):`, err.message);
  }

  try {
    deleteTelemetryDomainRows(telemetry, id, sourceIds);
  } catch (err) {
    if (typeof onDomainError === 'function') onDomainError('telemetry', err);
    else console.error(`[delete-ctm-session-saga] telemetry cleanup failed for ${id} (best-effort, reconciler will sweep):`, err.message);
  }

  // Authoritative — not wrapped in try/catch, must propagate.
  deleteCoreDomainRows(core, id, sourceIds);

  if (typeof tombstone === 'function') tombstone(id, sourceIds);

  return jsonlPaths;
}

module.exports = {
  CORE_CLEANUP_TABLES,
  FIREHOSE_SOURCE_TABLES,
  FIREHOSE_OWNER_ONLY_TABLE,
  FIREHOSE_V2_SESSION_TABLES,
  TELEMETRY_SOURCE_TABLES,
  CTM_SESSION_TOMBSTONES_TABLE,
  readAgentSourceIds,
  deleteFirehoseDomainRows,
  deleteTelemetryDomainRows,
  deleteCoreDomainRows,
  runDeleteCtmSessionSaga,
};
