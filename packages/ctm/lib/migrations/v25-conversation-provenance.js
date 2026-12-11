'use strict';

// Give the durable conversation store a `provenance` column, retype the user rows that were
// never human prompts as `context_note`, and re-derive `turn_id` so every item
// carries the turn its owning human prompt started.
//
// `conversation_text_items_v2` is STRICT with CHECK constraints on `kind` and
// `text`, so this is a table REBUILD, not an ALTER: the new kinds and the
// "empty text is legal for reasoning_hidden" rule cannot be added in place.
// Everything happens inside ONE transaction with foreign keys deferred; any
// failure (including the closing `PRAGMA foreign_key_check`) rolls back and
// leaves the original table byte-identical.
//
// Idempotent: a database that already has the column returns immediately.

const { classifyUserProvenance } = require('@memda/shared/conversation-provenance');
const { contentHash } = require('@memda/shared/conversation-admission');
const { rebuildTurnIndexForSessions } = require('../conversation-turn-index');
const {
  CONVERSATION_FTS_TRIGGERS_DDL,
  CONVERSATION_ITEM_INDEXES_DDL,
  CONVERSATION_ITEM_HUMAN_PROMPT_INDEX_DDL,
} = require('../conversation-store-v2');

// Batched so a large store never builds one giant statement.
const UPDATE_BATCH = 500;

// The post-migration shape. Kept literal (not imported from
// lib/conversation-store-v2.js) on purpose: a migration must reproduce the
// schema as of ITS version, so a later DDL change cannot silently rewrite what
// v25 produced on installs that already ran it.
const V25_TABLE_DDL = `
  CREATE TABLE conversation_text_items_v2__v25 (
    item_id INTEGER PRIMARY KEY,
    stable_key TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (
      'user_prompt',
      'context_note',
      'assistant_final',
      'assistant_progress',
      'assistant_reasoning',
      'reasoning_hidden',
      'activity_summary',
      'assistant_progress_summary',
      'assistant_context_summary'
    )),
    text TEXT NOT NULL CHECK (length(text) > 0 OR kind = 'reasoning_hidden'),
    content_hash BLOB NOT NULL,
    provenance TEXT NOT NULL DEFAULT '' CHECK (provenance IN (
      '', 'human', 'peer', 'task_notification', 'local_command', 'skill_load',
      'compaction', 'interrupted', 'harness_context', 'subagent'
    )),
    provider TEXT NOT NULL,
    model TEXT,
    source_event_digest TEXT NOT NULL DEFAULT '',
    provider_message_digest TEXT NOT NULL DEFAULT '',
    created_at_ms INTEGER NOT NULL,
    content_version INTEGER NOT NULL DEFAULT 1,
    updated_at_ms INTEGER,
    UNIQUE (session_id, stable_key)
  ) STRICT;
`;

// The Memda history import's staging table is the durable store's antechamber:
// stageMemdaHistoryImportBatch admits an item into it and activation commits it
// verbatim. It therefore has to accept exactly what the store accepts, so v25
// widens it to the same nine kinds and gives it the same provenance column.
// Staged rows belong to a generation whose byte cursor has already advanced, so
// they are CARRIED OVER (never dropped) and their user prompts are classified
// with the same classifier the item backfill uses.
const V25_IMPORT_STAGE_DDL = `
  CREATE TABLE conversation_import_stage_v2__v25 (
    session_id TEXT NOT NULL,
    import_generation INTEGER NOT NULL CHECK (import_generation > 0),
    stable_key TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (
      'user_prompt','context_note','assistant_final','assistant_progress',
      'assistant_reasoning','reasoning_hidden','activity_summary',
      'assistant_progress_summary','assistant_context_summary'
    )),
    text TEXT NOT NULL CHECK (length(text) > 0 OR kind = 'reasoning_hidden'),
    content_hash BLOB NOT NULL,
    provenance TEXT NOT NULL DEFAULT '' CHECK (provenance IN (
      '', 'human', 'peer', 'task_notification', 'local_command', 'skill_load',
      'compaction', 'interrupted', 'harness_context', 'subagent'
    )),
    provider TEXT NOT NULL,
    model TEXT,
    source_event_digest TEXT NOT NULL DEFAULT '',
    provider_message_digest TEXT NOT NULL DEFAULT '',
    created_at_ms INTEGER NOT NULL CHECK (created_at_ms >= 0),
    position_key TEXT NOT NULL,
    PRIMARY KEY (session_id,import_generation,stable_key),
    UNIQUE (session_id,import_generation,position_key),
    FOREIGN KEY (session_id) REFERENCES conversation_session_cutover_v2(session_id)
      ON DELETE CASCADE
  ) WITHOUT ROWID, STRICT;
`;

const V25_IMPORT_STAGE_INDEX_DDL = `
  CREATE INDEX IF NOT EXISTS idx_conversation_import_stage_v2_order
    ON conversation_import_stage_v2(session_id,import_generation,position_key,stable_key);
`;

function _tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

function _hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((col) => col.name === column);
}

function _applyBatched(statement, rows) {
  for (let at = 0; at < rows.length; at += UPDATE_BATCH) {
    for (const args of rows.slice(at, at + UPDATE_BATCH)) statement.run(...args);
  }
}

// Step 3 — provenance backfill. Streams `user_prompt` rows only and classifies
// each one from its text. A row that was never a human prompt becomes a
// context_note, which changes its content hash.
function _rebuildImportStage(db, stats) {
  if (!_tableExists(db, 'conversation_import_stage_v2')) return;
  if (_hasColumn(db, 'conversation_import_stage_v2', 'provenance')) return;
  db.exec(V25_IMPORT_STAGE_DDL);
  db.exec(`
    INSERT INTO conversation_import_stage_v2__v25
      (session_id,import_generation,stable_key,turn_id,kind,text,content_hash,provenance,
       provider,model,source_event_digest,provider_message_digest,created_at_ms,position_key)
    SELECT session_id,import_generation,stable_key,turn_id,kind,text,content_hash,'' AS provenance,
           provider,model,source_event_digest,provider_message_digest,created_at_ms,position_key
      FROM conversation_import_stage_v2
  `);
  const updateProvenance = db.prepare(`UPDATE conversation_import_stage_v2__v25
    SET provenance=? WHERE session_id=? AND import_generation=? AND stable_key=?`);
  const retype = db.prepare(`UPDATE conversation_import_stage_v2__v25
    SET provenance=?,kind='context_note',content_hash=?
    WHERE session_id=? AND import_generation=? AND stable_key=?`);
  const provenanceUpdates = [];
  const retypeUpdates = [];
  const rows = db.prepare(`SELECT session_id,import_generation,stable_key,provider,text
    FROM conversation_import_stage_v2__v25 WHERE kind='user_prompt'`).iterate();
  for (const row of rows) {
    const provider = String(row.provider || '') === 'openai' ? 'openai' : 'claude';
    const verdict = classifyUserProvenance({ provider, text: String(row.text || '') });
    if (verdict.unknownTag) stats.unknownTag += 1;
    const key = [row.session_id, row.import_generation, row.stable_key];
    if (verdict.provenance === 'human') {
      provenanceUpdates.push(['human', ...key]);
      continue;
    }
    retypeUpdates.push([
      verdict.provenance,
      Buffer.from(contentHash('context_note', String(row.text || '')), 'hex'),
      ...key,
    ]);
    stats.stagedReclassified += 1;
  }
  _applyBatched(updateProvenance, provenanceUpdates);
  _applyBatched(retype, retypeUpdates);
  stats.stagedRowsRebuilt = Number(
    db.prepare('SELECT COUNT(*) AS n FROM conversation_import_stage_v2__v25').get().n || 0,
  );
  db.exec(`
    DROP TABLE conversation_import_stage_v2;
    ALTER TABLE conversation_import_stage_v2__v25 RENAME TO conversation_import_stage_v2;
    ${V25_IMPORT_STAGE_INDEX_DDL}
  `);
}

function _backfillProvenance(db, stats) {
  const updateProvenance = db.prepare(
    'UPDATE conversation_text_items_v2__v25 SET provenance=? WHERE item_id=?',
  );
  const retype = db.prepare(
    'UPDATE conversation_text_items_v2__v25 SET provenance=?,kind=\'context_note\',content_hash=? WHERE item_id=?',
  );
  const provenanceUpdates = [];
  const retypeUpdates = [];
  const rows = db.prepare(
    "SELECT item_id,provider,text FROM conversation_text_items_v2__v25 WHERE kind='user_prompt'",
  ).iterate();
  for (const row of rows) {
    const provider = String(row.provider || '') === 'openai' ? 'openai' : 'claude';
    const verdict = classifyUserProvenance({ provider, text: String(row.text || '') });
    if (verdict.unknownTag) stats.unknownTag += 1;
    if (verdict.provenance === 'human') {
      provenanceUpdates.push(['human', row.item_id]);
      continue;
    }
    retypeUpdates.push([
      verdict.provenance,
      Buffer.from(contentHash('context_note', String(row.text || '')), 'hex'),
      row.item_id,
    ]);
    stats.promptsReclassified += 1;
  }
  _applyBatched(updateProvenance, provenanceUpdates);
  _applyBatched(retype, retypeUpdates);
}

// Step 4 — turn re-derivation: walk each session in placement order;
// a human user_prompt owns the turn it already carries, and every later row
// inherits it; rows before the first human prompt are 'setup'. A row with no
// placement row has no position in the session, so it keeps its turn id.
//
// Set-based on purpose. The row-at-a-time version of this walk issued one
// prepared UPDATE per row — the single biggest cost in the
// migration and the only part with no headroom under the 5 s budget. The
// running SUM over the placement order assigns each row the ordinal of the
// human prompt that precedes it (0 before the first), which is exactly the
// carry the sequential walk computed.
function _rederiveTurns(db, stats, table = 'conversation_text_items_v2__v25', { sessionId = null } = {}) {
  const scoped = typeof sessionId === 'string' && sessionId.length > 0;
  db.prepare(`
    CREATE TEMP TABLE v25_turn_map AS
    WITH ordered AS (
      SELECT i.item_id AS item_id,
             i.session_id AS session_id,
             i.turn_id AS turn_id,
             (i.kind='user_prompt' AND i.provenance='human') AS owns,
             p.position_key AS position_key
        FROM ${table} i
        JOIN conversation_item_placement_v2 p
          ON p.session_id=i.session_id AND p.stable_key=i.stable_key
        ${scoped ? 'WHERE i.session_id = ?' : ''}
    ),
    grouped AS (
      SELECT item_id, session_id, turn_id, owns,
             SUM(owns) OVER (PARTITION BY session_id ORDER BY position_key
                             ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS turn_ordinal
        FROM ordered
    ),
    owners AS (
      SELECT session_id, turn_ordinal, turn_id FROM grouped WHERE owns=1
    )
    SELECT g.item_id AS item_id, COALESCE(o.turn_id, 'setup') AS wanted
      FROM grouped g
      LEFT JOIN owners o
        ON o.session_id=g.session_id AND o.turn_ordinal=g.turn_ordinal
     WHERE g.owns=0
  `).run(...(scoped ? [sessionId] : []));
  db.exec('CREATE UNIQUE INDEX v25_turn_map_item ON v25_turn_map(item_id)');
  const info = db.prepare(`
    UPDATE ${table} AS t
       SET turn_id=m.wanted
      FROM v25_turn_map m
     WHERE m.item_id=t.item_id AND t.turn_id IS NOT m.wanted
       ${scoped ? 'AND t.session_id = ?' : ''}
  `).run(...(scoped ? [sessionId] : []));
  stats.turnsRederived = Number(info.changes || 0);
  db.exec('DROP TABLE v25_turn_map');
}

function migrateToV25({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  const db = getDb();

  const stats = {
    rowsRebuilt: 0, promptsReclassified: 0, turnsRederived: 0, unknownTag: 0,
    stagedRowsRebuilt: 0, stagedReclassified: 0,
  };
  // v25 rebuilds two tables, and a database can legitimately have one without
  // the other (a fresh item store beside an in-flight Memda import). They are
  // rebuilt in ONE transaction anyway: two transactions can leave a database at
  // schema_version 24 with a WIDENED staging table if the second one throws,
  // and nothing would ever rebuild it again. The per-table guards inside
  // `_rebuildImportStage` / `itemsNeedRebuild` are what handle "either may be
  // absent"; the single transaction is what makes the pair all-or-nothing.
  const itemsNeedRebuild = _tableExists(db, 'conversation_text_items_v2')
    && !_hasColumn(db, 'conversation_text_items_v2', 'provenance');

  // The placement table's FK points at the table being swapped, so foreign keys
  // stay off for the whole transaction. `defer_foreign_keys` additionally holds
  // any deferred constraint until COMMIT, and the explicit foreign_key_check
  // below is what actually proves the result is sound.
  const foreignKeysWereOn = Number(db.pragma('foreign_keys', { simple: true })) === 1;
  if (foreignKeysWereOn) db.pragma('foreign_keys = OFF');
  // A whole-table rebuild is page-churn bound. A bigger page cache and an
  // in-memory temp store keep the turn map and the rebuilt table's hot pages
  // off disk for the one transaction; both are connection-scoped and restored
  // below, so nothing about the running process's steady state changes.
  const priorCacheSize = db.pragma('cache_size', { simple: true });
  const priorTempStore = db.pragma('temp_store', { simple: true });
  db.pragma('cache_size = -262144'); // 256 MiB
  db.pragma('temp_store = MEMORY');
  try {
    const run = db.transaction(() => {
      db.pragma('defer_foreign_keys = ON');
      _rebuildImportStage(db, stats);
      if (!itemsNeedRebuild) return;
      db.exec(V25_TABLE_DDL);
      db.exec(`
        INSERT INTO conversation_text_items_v2__v25
          (item_id,stable_key,session_id,turn_id,kind,text,content_hash,provenance,
           provider,model,source_event_digest,provider_message_digest,created_at_ms,
           content_version,updated_at_ms)
        SELECT item_id,stable_key,session_id,turn_id,kind,text,content_hash,'' AS provenance,
               provider,model,source_event_digest,provider_message_digest,created_at_ms,
               content_version,updated_at_ms
          FROM conversation_text_items_v2
      `);
      stats.rowsRebuilt = Number(
        db.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2__v25').get().n || 0,
      );

      _backfillProvenance(db, stats);
      _rederiveTurns(db, stats);

      // DROP TABLE takes the table's INDEXES **and its TRIGGERS** with it, and
      // the three FTS triggers are the only thing keeping the external-content
      // conversation_text_fts_v2 in sync. Losing them is silent — the FTS table
      // keeps answering COUNT(*) from its stored size while every row written
      // afterwards goes unindexed — so both are recreated here, from the SAME
      // DDL constants lib/conversation-store-v2.js uses for a fresh install.
      // item_id values are preserved by the INSERT … SELECT above, so the FTS
      // index's existing rowids stay valid and no reindex is needed.
      db.exec(`
        DROP TABLE conversation_text_items_v2;
        ALTER TABLE conversation_text_items_v2__v25 RENAME TO conversation_text_items_v2;
        ${CONVERSATION_ITEM_INDEXES_DDL}
        ${CONVERSATION_ITEM_HUMAN_PROMPT_INDEX_DDL}
        ${CONVERSATION_FTS_TRIGGERS_DDL}
      `);

      // SCOPED on purpose. A bare `PRAGMA foreign_key_check` walks EVERY table
      // in the database, and CTM's base schema carries ~25 REFERENCES clauses
      // that have always run with foreign_keys OFF -- one unrelated legacy
      // orphan would roll back a correct migration and halt the ladder forever.
      // The swapped table has exactly TWO children -- `conversation_item_placement_v2`
      // (lib/conversation-store-v2.js, FK on (session_id, stable_key)) and
      // `conversation_projection_outbox_v2` (same file, FK on stable_key) -- and
      // those two are the only things this rebuild can break, so those two are
      // what it checks. A future child of conversation_text_items_v2 belongs in
      // this list.
      for (const child of ['conversation_item_placement_v2', 'conversation_projection_outbox_v2']) {
        if (!_tableExists(db, child)) continue;
        const violations = db.prepare(`PRAGMA foreign_key_check(${child})`).all();
        if (violations.length) {
          throw new Error(`v25 rebuild left ${violations.length} foreign-key violation(s) in ${child}`);
        }
      }
    });
    run.immediate ? run.immediate() : run();
  } finally {
    db.pragma(`cache_size = ${priorCacheSize}`);
    db.pragma(`temp_store = ${priorTempStore}`);
    if (foreignKeysWereOn) db.pragma('foreign_keys = ON');
  }

  setSchemaVersion(25);
  if (!itemsNeedRebuild) {
    log.log('[db] Schema migrated to v25 (conversation provenance: item store '
      + `already at the v25 shape or absent; stagedRowsRebuilt=${stats.stagedRowsRebuilt})`);
    return stats;
  }
  log.log('[db] Schema migrated to v25 (conversation provenance: '
    + `rowsRebuilt=${stats.rowsRebuilt} promptsReclassified=${stats.promptsReclassified} `
    + `turnsRederived=${stats.turnsRederived} stagedRowsRebuilt=${stats.stagedRowsRebuilt} `
    + `stagedReclassified=${stats.stagedReclassified} unknownTag=${stats.unknownTag})`);
  return stats;
}

// v26 re-runs the same walk over the live table; one rule, one implementation.
function rederiveTurnOwnership(db, table = 'conversation_text_items_v2', { sessionId = null } = {}) {
  const stats = { turnsRederived: 0 };
  _rederiveTurns(db, stats, table, { sessionId });
  // A scoped re-own on the live table moves rows between turns: the turn index follows.
  if (stats.turnsRederived > 0 && table === 'conversation_text_items_v2' && typeof sessionId === 'string' && sessionId) {
    rebuildTurnIndexForSessions(db, [sessionId]);
  }
  return stats.turnsRederived;
}

// (boot-time backfill): sessions whose cutover was already 'active' before
// the change landed never pass back through lib/memda-history-migrator-v2.js:497's
// per-activation rederiveTurnOwnership call, so a 'setup'-owned row positioned
// after that session's first human prompt stays damaged in storage forever —
// Read-time deriveSetupOwners only repairs the served page, not the row.
// `table` is validated against /^[A-Za-z0-9_]+$/ before interpolation below.
function listSetupOwnerBacklog(db, table = 'conversation_text_items_v2') {
  if (!/^[A-Za-z0-9_]+$/.test(String(table))) throw new TypeError(`listSetupOwnerBacklog: bad table name ${table}`);
  if (!_tableExists(db, table) || !_tableExists(db, 'conversation_item_placement_v2')) return [];
  return db.prepare(`
    WITH firstprompt AS (
      SELECT i.session_id, MIN(p.position_key) AS pk
        FROM ${table} i JOIN conversation_item_placement_v2 p
          ON p.session_id=i.session_id AND p.stable_key=i.stable_key
       WHERE i.kind='user_prompt' AND i.provenance='human' GROUP BY i.session_id)
    SELECT i.session_id AS sessionId, COUNT(*) AS rows
      FROM ${table} i JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
      JOIN firstprompt f ON f.session_id=i.session_id
     WHERE i.turn_id='setup' AND p.position_key > f.pk GROUP BY i.session_id ORDER BY rows DESC
  `).all();
}

function backfillSetupTurnOwners(db, table = 'conversation_text_items_v2') {
  const backlog = listSetupOwnerBacklog(db, table);
  let rowsRederived = 0;
  for (const { sessionId } of backlog) {
    const run = db.transaction(() => rederiveTurnOwnership(db, table, { sessionId }));
    rowsRederived += run.immediate ? run.immediate() : run();
  }
  return { sessions: backlog.length, rowsRederived };
}

module.exports = {
  migrateToV25, rederiveTurnOwnership, V25_TABLE_DDL,
  listSetupOwnerBacklog, backfillSetupTurnOwners,
};
