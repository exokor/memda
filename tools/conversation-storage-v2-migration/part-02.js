// @a4-section conversation-storage-v2-migration/part-02 -- moved verbatim from ../conversation-storage-v2-migration.js (V lines 1133-2127) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let CONVERSATION_TABLE_NAME_RE, CTM_KNOWN_CONVERSATION_TABLES, CTM_LEGACY_CONVERSATION_TABLES,
  CTM_POST_BOOT_CONTROL_TABLES, CTM_RETAINED_HISTORY_GUARD, CTM_RETAINED_HISTORY_TABLES,
  CTM_RETIRED_HISTORY_FTS_TABLE, CTM_RETIRED_HISTORY_TABLES, DEFAULT_MIGRATION_BATCH_BYTES, DURABLE_KINDS,
  MEMDA_BASELINE_EMPTY_COLUMNS, MEMDA_PROJECTABLE_KINDS_SQL, PURGE_FK_TABLES, _columns,
  _compareStableKeyStreams, _ctmConversationBlobOutcome, _ctmHistoryFtsSyncTriggers, _ctmLegacyRowOutcome,
  _ensurePrivateDir, _hashCanonicalRecord, _memdaLegacyRowOutcome, _quoteIdentifier,
  _selectCtmConversationBlobBatch, _selectCtmLegacyBatch, _selectMemdaLegacyBatch, _stableKeyRows, _tableExists,
  contentHash, crypto, ctmRetainedHistoryGuardClean, ctmStore, fs, path, placement, pruneKeep,
  requireCtmDependency, sanitizeInspectionViolations;
srv.$mirrors({
  CONVERSATION_TABLE_NAME_RE: (v) => { CONVERSATION_TABLE_NAME_RE = v; },
  CTM_KNOWN_CONVERSATION_TABLES: (v) => { CTM_KNOWN_CONVERSATION_TABLES = v; },
  CTM_LEGACY_CONVERSATION_TABLES: (v) => { CTM_LEGACY_CONVERSATION_TABLES = v; },
  CTM_POST_BOOT_CONTROL_TABLES: (v) => { CTM_POST_BOOT_CONTROL_TABLES = v; },
  CTM_RETAINED_HISTORY_GUARD: (v) => { CTM_RETAINED_HISTORY_GUARD = v; },
  CTM_RETAINED_HISTORY_TABLES: (v) => { CTM_RETAINED_HISTORY_TABLES = v; },
  CTM_RETIRED_HISTORY_FTS_TABLE: (v) => { CTM_RETIRED_HISTORY_FTS_TABLE = v; },
  CTM_RETIRED_HISTORY_TABLES: (v) => { CTM_RETIRED_HISTORY_TABLES = v; },
  DEFAULT_MIGRATION_BATCH_BYTES: (v) => { DEFAULT_MIGRATION_BATCH_BYTES = v; },
  DURABLE_KINDS: (v) => { DURABLE_KINDS = v; },
  MEMDA_BASELINE_EMPTY_COLUMNS: (v) => { MEMDA_BASELINE_EMPTY_COLUMNS = v; },
  MEMDA_PROJECTABLE_KINDS_SQL: (v) => { MEMDA_PROJECTABLE_KINDS_SQL = v; },
  PURGE_FK_TABLES: (v) => { PURGE_FK_TABLES = v; }, _columns: (v) => { _columns = v; },
  _compareStableKeyStreams: (v) => { _compareStableKeyStreams = v; },
  _ctmConversationBlobOutcome: (v) => { _ctmConversationBlobOutcome = v; },
  _ctmHistoryFtsSyncTriggers: (v) => { _ctmHistoryFtsSyncTriggers = v; },
  _ctmLegacyRowOutcome: (v) => { _ctmLegacyRowOutcome = v; },
  _ensurePrivateDir: (v) => { _ensurePrivateDir = v; },
  _hashCanonicalRecord: (v) => { _hashCanonicalRecord = v; },
  _memdaLegacyRowOutcome: (v) => { _memdaLegacyRowOutcome = v; },
  _quoteIdentifier: (v) => { _quoteIdentifier = v; },
  _selectCtmConversationBlobBatch: (v) => { _selectCtmConversationBlobBatch = v; },
  _selectCtmLegacyBatch: (v) => { _selectCtmLegacyBatch = v; },
  _selectMemdaLegacyBatch: (v) => { _selectMemdaLegacyBatch = v; },
  _stableKeyRows: (v) => { _stableKeyRows = v; }, _tableExists: (v) => { _tableExists = v; },
  contentHash: (v) => { contentHash = v; }, crypto: (v) => { crypto = v; },
  ctmRetainedHistoryGuardClean: (v) => { ctmRetainedHistoryGuardClean = v; },
  ctmStore: (v) => { ctmStore = v; }, fs: (v) => { fs = v; }, path: (v) => { path = v; },
  placement: (v) => { placement = v; }, pruneKeep: (v) => { pruneKeep = v; },
  requireCtmDependency: (v) => { requireCtmDependency = v; },
  sanitizeInspectionViolations: (v) => { sanitizeInspectionViolations = v; },
});
// @a4-prelude-end

function scanDatabaseForCanaries(db, canaries) {
  const needles = [...new Set((Array.isArray(canaries) ? canaries : []).map(String).filter(Boolean))];
  const hits = [];
  if (!needles.length) return hits;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  for (const { name: table } of tables) {
    for (const column of _columns(db, table)) {
      for (const canary of needles) {
        try {
          const row = db.prepare(`SELECT rowid FROM ${_quoteIdentifier(table)} WHERE instr(CAST(${_quoteIdentifier(column)} AS TEXT),?)>0 LIMIT 1`).get(canary);
          if (row) hits.push({ table, column, canary });
        } catch { /* virtual/shadow tables may not expose rowid or scalar values */ }
      }
    }
  }
  return hits;
}

function _prohibitedColumns(kind) {
  return kind === 'memda' ? {
    chat_messages: ['attachments'],
    chat_message_parts: ['tool_name','status','title','summary','data_json','model_projection'],
    runtime_events: ['message_id','tool_name','summary','payload_json'],
    skill_executions: ['tool_calls','tool_results','error','decision_reason'],
    coding_agent_sessions: ['tool_calls','files_modified','git_diff'],
    conversation_turns: ['attachments_json'],
    conversation_context_snapshots: ['messages_json','provider_request_ref'],
    conversation_attempts: ['error'],
    conversation_context_generations: ['messages_json'],
    conversation_events: ['payload_json'],
    initiative_log: ['state_snapshot','reasoning','decision_data'],
    sessions: ['compacted_messages','metadata'],
    shadow_results: ['judge_reasoning','error'],
    eval_diagnostics: ['tool_sequence'],
  } : {
    ctm_runtime_events: ['payload_json'],
    ctm_runtime_turns: ['model_route_json','compact_boundary_json','metadata_json'],
    ctm_runtime_input_envelopes: ['text','attachments_json','metadata_json','payload'],
    ctm_runtime_route_snapshots: ['metadata_json'],
    ctm_runtime_approvals: ['source_event_id','prompt','tool_name','decision','decided_by','metadata_json'],
    runtime_tasks: ['label','tool_name','summary','input_preview','output_ref','control_caps','metadata_json'],
    prompt_executions: ['tool_uses','image_refs'],
    approval_observations: [
      'approval_tool','network_host','command_summary','session_command','redacted_screen_tail','debug_lines',
    ],
    permission_log: ['tool_name','details'],
    approval_decisions: [
      'tool_name','command_summary','full_context','warning_text','reasoning',
      'command_signature','tool_call_id','approval_options_json','resolution_result_json',
    ],
  };
}

// The conversation-storage v2 contract protects CONTENT, not
// columns. These 8 columns are Memda's own baseline DDL (packages/agent/brain/schema.js
// createTables(), additive-only) and are legitimately present on every fresh brain.
// Their mere presence is not a violation; a non-empty value is
// (code 'prohibited_rows'). The empty set lives in the contract module so no
// literal is duplicated here. `_quoteIdentifier` guards the identifier; the empty
// value is a fixed contract constant, inlined as an SQL literal because
// _countWhere/_existsWhere take no bind parameters.
function _memdaBaselineEmptyColumns() {
  return Object.entries(MEMDA_BASELINE_EMPTY_COLUMNS)
    .map(([id, { empty }]) => {
      const separator = id.indexOf('.');
      return { id, table: id.slice(0, separator), column: id.slice(separator + 1), empty };
    });
}

function _memdaEmptySqlLiteral(empty) {
  return empty === null ? 'NULL' : `'${String(empty).replace(/'/g, "''")}'`;
}

function _memdaBaselineEmptyPredicate(column, empty) {
  const col = _quoteIdentifier(column);
  // A NULL value is always "empty"; a NOT NULL column (three of the 8) still
  // takes its literal empty value, which is what the equality branch matches.
  if (empty === null) return `${col} IS NOT NULL`;
  return `NOT (${col} IS NULL OR ${col} = ${_memdaEmptySqlLiteral(empty)})`;
}

// Sanitize the 8 in place instead of dropping them, so a
// Memda writer naming one of these columns (observed: conversation_context_snapshots.messages_json,
// packages/agent/brain/conversation.js:315-318) keeps working after the purge.
function _sanitizeMemdaBaselineEmptyColumns(db) {
  const report = {};
  for (const { id, table, column, empty } of _memdaBaselineEmptyColumns()) {
    if (!_columns(db, table).includes(column)) continue;
    const where = _memdaBaselineEmptyPredicate(column, empty);
    report[id] = db.prepare(
      `UPDATE ${_quoteIdentifier(table)} SET ${_quoteIdentifier(column)} = ${_memdaEmptySqlLiteral(empty)} WHERE ${where}`,
    ).run().changes;
  }
  return report;
}

function _countWhere(db, table, where = '1=1') {
  if (!_tableExists(db, table)) return 0;
  try { return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${_quoteIdentifier(table)} WHERE ${where}`).get().n); }
  catch { return 0; }
}

// Bounded existence probe for the clean boot path -- SELECT 1 ... LIMIT 1 is
// O(schema) via an index/rowid seek, never the O(rows) full scan a COUNT(*) forces
// over an unindexed predicate.
function _existsWhere(db, table, where = '1=1') {
  if (!_tableExists(db, table)) return false;
  try { return !!db.prepare(`SELECT 1 FROM ${_quoteIdentifier(table)} WHERE ${where} LIMIT 1`).get(); }
  catch { return false; }
}

function inspectDatabaseAbsence(db, {
  kind = 'ctm', allowEmptyLegacyTables = false, allowPostBootControlRows = false,
  allowRetainedCtmHistoryRows = false, countViolations = false,
} = {}) {
  const prohibitedColumns = [];
  // The 8 Memda baseline columns are allowed to be present
  // while empty, so they are skipped here and content-checked below instead.
  const baselineEmptyIds = kind === 'memda' ? new Set(Object.keys(MEMDA_BASELINE_EMPTY_COLUMNS)) : null;
  for (const [table, names] of Object.entries(_prohibitedColumns(kind))) {
    const present = new Set(_columns(db, table));
    for (const column of names) {
      if (baselineEmptyIds?.has(`${table}.${column}`)) continue;
      if (present.has(column)) prohibitedColumns.push({ table, column });
    }
  }
  const existingLegacyTables = kind === 'ctm'
    ? CTM_LEGACY_CONVERSATION_TABLES.filter((table) => _tableExists(db, table))
    : [];
  const prohibitedTables = kind === 'ctm'
    ? (allowEmptyLegacyTables ? [] : existingLegacyTables.filter(
      (table) => !allowRetainedCtmHistoryRows || !CTM_RETAINED_HISTORY_TABLES.has(table),
    ))
    : (_tableExists(db, 'coding_events') ? ['coding_events'] : []);
  const prohibitedRows = [];
  const unknownTableRows = [];
  const prohibitedSchema = [];
  const inspectedRows = new Set();
  const addRows = (table, where = '1=1') => {
    const key = `${table}\0${where}`;
    if (inspectedRows.has(key)) return;
    inspectedRows.add(key);
    if (countViolations) {
      const count = _countWhere(db, table, where);
      if (count > 0) prohibitedRows.push({ table, count });
    } else if (_existsWhere(db, table, where)) {
      prohibitedRows.push({ table, count: 1 });
    }
  };
  if (kind === 'ctm') {
    for (const retiredTable of CTM_RETIRED_HISTORY_TABLES) {
      if (_tableExists(db, retiredTable)) prohibitedSchema.push({ objectId: retiredTable, count: 1 });
    }
    if (!_tableExists(db, CTM_RETIRED_HISTORY_FTS_TABLE)) {
      const orphanedTriggerCount = _ctmHistoryFtsSyncTriggers(db).length;
      if (orphanedTriggerCount > 0) prohibitedSchema.push({
        objectId: CTM_RETIRED_HISTORY_FTS_TABLE,
        count: orphanedTriggerCount,
      });
    }
    for (const table of existingLegacyTables) {
      if (allowRetainedCtmHistoryRows && CTM_RETAINED_HISTORY_TABLES.has(table)) continue;
      if (allowRetainedCtmHistoryRows && allowPostBootControlRows
        && table === 'session_message_rows_fts') continue;
      if (!allowPostBootControlRows || !CTM_POST_BOOT_CONTROL_TABLES.has(table)) addRows(table);
    }
    for (const table of [
      'session_message_rows','session_messages','transcript_events','ctm_runtime_input_envelopes',
      'ctm_runtime_route_snapshots','ctm_runtime_approvals','permission_log','approval_decisions',
      'approval_observations','conversation_events','conversation_item_sources',
      'conversation_materializations','conversation_artifact_provenance','conversation_attachment_refs',
      'conversation_context_snapshots',
    ]) {
      if (allowRetainedCtmHistoryRows && table === 'session_message_rows') continue;
      if (!allowPostBootControlRows || !CTM_POST_BOOT_CONTROL_TABLES.has(table)) addRows(table);
    }
    for (const entry of db.prepare('PRAGMA table_list').all()) {
      const table = String(entry.name || '');
      if (entry.schema !== 'main' || entry.type === 'shadow'
        || !CONVERSATION_TABLE_NAME_RE.test(table)
        || CTM_KNOWN_CONVERSATION_TABLES.has(table)) continue;
      if (countViolations) {
        const count = _countWhere(db, table, '1=1');
        if (count > 0) unknownTableRows.push({ table, count });
      } else if (_existsWhere(db, table, '1=1')) {
        unknownTableRows.push({ table, count: 1 });
      }
    }
    if (allowRetainedCtmHistoryRows && !ctmRetainedHistoryGuardClean(db)) {
      prohibitedRows.push({ table: CTM_RETAINED_HISTORY_GUARD, count: 1 });
    }
  } else {
    if (!allowPostBootControlRows) addRows('runtime_events');
    addRows('chat_message_parts', "part_type NOT IN ('assistant_progress_summary','assistant_context_summary')");
    addRows('chat_messages', "role NOT IN ('user','assistant') OR length(trim(content))=0");
    if (_tableExists(db, 'memories')) addRows('memories',
      "source IN ('claude-code-jsonl','codex-jsonl','gemini-jsonl','opencode-jsonl','memda-jsonl') OR memory_type LIKE 'coding_session_%'");
    // Each allowed baseline column still fails closed on
    // CONTENT -- a row whose value is neither NULL nor the column's empty value
    // is a prohibited_rows violation keyed by `<table>.<column>`.
    for (const { id, table, column, empty } of _memdaBaselineEmptyColumns()) {
      if (!_columns(db, table).includes(column)) continue;
      const where = _memdaBaselineEmptyPredicate(column, empty);
      if (countViolations) {
        const count = _countWhere(db, table, where);
        if (count > 0) prohibitedRows.push({ table: id, count });
      } else if (_existsWhere(db, table, where)) {
        prohibitedRows.push({ table: id, count: 1 });
      }
    }
  }
  const violations = sanitizeInspectionViolations([
    ...prohibitedColumns.map(({ table, column }) => ({
      code: 'prohibited_columns', objectId: `${table}.${column}`, count: 1,
    })),
    ...prohibitedTables.map((table) => ({
      code: 'prohibited_tables', objectId: table, count: 1,
    })),
    ...prohibitedRows.map(({ table, count }) => ({
      code: 'prohibited_rows', objectId: table, count,
    })),
    ...unknownTableRows.map(({ table, count }) => ({
      code: 'unknown_conversation_table_rows', objectId: table, count,
    })),
    ...prohibitedSchema.map(({ objectId, count }) => ({
      code: 'prohibited_schema', objectId, count,
    })),
  ]);
  return {
    ok: prohibitedColumns.length === 0 && prohibitedTables.length === 0
      && prohibitedRows.length === 0 && unknownTableRows.length === 0
      && prohibitedSchema.length === 0,
    prohibitedColumns,
    prohibitedTables,
    prohibitedRows,
    unknownTableRows,
    prohibitedSchema,
    violations,
  };
}

function verifyDatabase(db, {
  kind = 'ctm', canaries = [], allowRetainedCtmHistoryRows = false,
} = {}) {
  const integrity = db.pragma('integrity_check');
  // PRAGMA foreign_key_check(<table>) checks only the FKs declared on that
  // table's own CREATE TABLE, so the purge verification asks exactly the tables
  // the purge mutates (PURGE_FK_TABLES[kind]); absent tables are skipped (the
  // purge is table-exists-guarded on memda, and CTM specs share one schema shape).
  const scopedTables = PURGE_FK_TABLES[kind] || [];
  const scopedKey = (row) => `${row.table}\0${row.parent}`;
  const scopedRowsByTable = new Map();
  const foreignKeys = [];
  for (const table of scopedTables) {
    if (!_tableExists(db, table)) continue;
    const rows = db.pragma(`foreign_key_check(${_quoteIdentifier(table)})`);
    for (const row of rows) {
      const key = scopedKey(row);
      scopedRowsByTable.set(key, (scopedRowsByTable.get(key) || 0) + 1);
      foreignKeys.push(row);
    }
  }
  // The bare whole-database result is still taken, but only rows the scoped
  // check above did not already cover are surfaced, grouped per (table, parent).
  // `ok` NEVER depends on this list: it exists so a pre-existing violation the
  // purge cannot have caused (e.g. the brain's historical dangling
  // knowledge.superseded_by pointers) is reported to the journal and stderr
  // instead of silently disappearing behind a scoped green.
  const preexistingForeignKeys = (() => {
    const groups = new Map();
    for (const row of db.pragma('foreign_key_check')) {
      const key = scopedKey(row);
      if (scopedRowsByTable.has(key)) continue;
      const group = groups.get(key) || { table: row.table, parent: row.parent, count: 0 };
      group.count += 1;
      groups.set(key, group);
    }
    return [...groups.values()].sort((a, b) => `${a.table}\0${a.parent}`.localeCompare(`${b.table}\0${b.parent}`));
  })();
  // Exact counts here matter: verifyDatabase output is what a planned re-run's
  // restart diagnostics and purge/clean-backup checkpoints report.
  // purgeCtmLegacy never empties
  // CTM_POST_BOOT_CONTROL_TABLES rows (they are cursors/counters/decision ledgers a live
  // server legitimately repopulates), so a row surviving in one of them is never itself a
  // purge-verification failure -- only their listed prohibited columns are.
  // kind === 'ctm' only: the flag is a CTM-control-table exemption, and the Memda brain has
  // no control tables -- passing it there would switch off the runtime_events purge check
  // (inspectDatabaseAbsence's only use of it on the memda branch), which purgeMemdaLegacy's
  // own report depends on this function to confirm.
  const absence = inspectDatabaseAbsence(db, {
    kind, allowRetainedCtmHistoryRows, countViolations: true, allowPostBootControlRows: kind === 'ctm',
  });
  const fts = [];
  const externalContentTables = {
    conversation_text_fts_v2: 'conversation_text_items_v2',
    conversation_projection_fts_v2: 'conversation_projection_v2',
  };
  const virtualTables = db.prepare(`SELECT name FROM sqlite_master
    WHERE type='table' AND lower(sql) LIKE '%using fts5%' ORDER BY name`).all();
  for (const { name } of virtualTables) {
    // Domain split retires the former base copy by renaming it before the
    // authoritative table moves to its domain database. An external-content
    // FTS tomb can no longer be queried once its content table has moved; it is
    // not an active index and must not make an otherwise verified migration
    // fail. Raw canary scanning still inspects every readable retired table.
    if (name.startsWith('_retired_split__')) continue;
    try {
      const count = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${_quoteIdentifier(name)}`).get().n);
      const contentTable = externalContentTables[name];
      const contentRows = contentTable && _tableExists(db, contentTable)
        ? Number(db.prepare(`SELECT COUNT(*) AS n FROM ${_quoteIdentifier(contentTable)}`).get().n)
        : null;
      fts.push({
        table: name,
        ok: contentRows == null || count === contentRows,
        rows: count,
        contentTable: contentTable || null,
        contentRows,
      });
    } catch (error) {
      fts.push({ table: name, ok: false, error: String(error && error.message || error) });
    }
  }
  const canaryHits = scanDatabaseForCanaries(db, canaries);
  const integrityOk = integrity.length === 1 && String(integrity[0].integrity_check || '').toLowerCase() === 'ok';
  return {
    kind,
    ok: integrityOk && foreignKeys.length === 0 && absence.ok
      && canaryHits.length === 0 && fts.every((row) => row.ok),
    integrity,
    foreignKeys,
    preexistingForeignKeys,
    prohibitedColumns: absence.prohibitedColumns,
    prohibitedTables: absence.prohibitedTables,
    prohibitedRows: absence.prohibitedRows,
    unknownTableRows: absence.unknownTableRows,
    violations: absence.violations,
    prohibitedSchema: absence.prohibitedSchema,
    canaryHits,
    fts,
  };
}

function createCleanDatabaseCopy(db, destination, {
  kind = 'ctm', canaries = [], allowRetainedCtmHistoryRows = false,
} = {}) {
  const target = path.resolve(String(destination || ''));
  if (!destination || target === path.parse(target).root || fs.existsSync(target)) {
    throw new Error('clean database destination must be a new explicit file');
  }
  _ensurePrivateDir(path.dirname(target));
  try { db.pragma('wal_checkpoint(FULL)'); } catch {}
  db.prepare('VACUUM INTO ?').run(target);
  _applyPrivateDatabaseMetadata(target, db.name);
  const Database = requireCtmDependency('better-sqlite3');
  const clean = new Database(target, { readonly: true, fileMustExist: true });
  let verification;
  try {
    verification = verifyDatabase(clean, { kind, canaries, allowRetainedCtmHistoryRows });
  }
  finally { clean.close(); }
  if (!verification.ok) {
    const error = new Error('clean database verification failed');
    error.verification = verification;
    try { fs.unlinkSync(target); } catch {}
    throw error;
  }
  const binaryCanaryHits = scanFileForCanaries(target, canaries);
  if (binaryCanaryHits.length) {
    const error = new Error('clean database binary canary verification failed');
    error.binaryCanaryHits = binaryCanaryHits;
    try { fs.unlinkSync(target); } catch {}
    throw error;
  }
  return { path: target, bytes: fs.statSync(target).size, verification, binaryCanaryHits };
}

function createVerifiedCleanBackupFromFile(dbPath, destination, {
  kind = 'ctm', canaries = [], scanFile = scanFileForCanaries,
  allowRetainedCtmHistoryRows = false,
} = {}) {
  const source = path.resolve(String(dbPath || ''));
  const target = path.resolve(String(destination || ''));
  if (!dbPath || !fs.existsSync(source) || !destination
    || target === path.parse(target).root || target === source || fs.existsSync(target)) {
    throw new Error('verified clean backup requires distinct explicit source and destination files');
  }
  _ensurePrivateDir(path.dirname(target));
  try {
    fs.copyFileSync(source, target,
      fs.constants.COPYFILE_EXCL | (fs.constants.COPYFILE_FICLONE || 0));
    _applyPrivateDatabaseMetadata(target, source);
    _fsyncFile(target);
    _fsyncDirectory(path.dirname(target));
    const clean = _openDatabase(target, { readonly: true, fileMustExist: true });
    let verification;
    try {
      verification = verifyDatabase(clean, {
        kind, canaries, allowRetainedCtmHistoryRows,
      });
    } finally { clean.close(); }
    if (!verification.ok) {
      const error = new Error('verified clean backup database verification failed');
      error.verification = verification;
      throw error;
    }
    const binaryCanaryHits = scanFile(target, canaries);
    if (binaryCanaryHits.length) {
      const error = new Error('verified clean backup binary canary verification failed');
      error.binaryCanaryHitCount = binaryCanaryHits.length;
      throw error;
    }
    return { path: target, bytes: fs.statSync(target).size, verification, binaryCanaryHits };
  } catch (error) {
    try { fs.rmSync(target, { force: true }); }
    catch (cleanupError) { error.cleanupCode = String(cleanupError?.code || 'cleanup_failed'); }
    throw error;
  }
}

function inventoryDatabase(db, { exactCounts = false } = {}) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const hasStats = _tableExists(db, 'sqlite_stat1');
  const tables = rows.map(({ name }) => {
    let count = null;
    let estimate = null;
    if (exactCounts) {
      try { count = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${_quoteIdentifier(name)}`).get().n); } catch {}
    } else if (hasStats) {
      try {
        const stat = db.prepare('SELECT stat FROM sqlite_stat1 WHERE tbl=? LIMIT 1').get(name)?.stat;
        const parsed = Number(String(stat || '').split(/\s+/, 1)[0]);
        if (Number.isSafeInteger(parsed) && parsed >= 0) estimate = parsed;
      } catch {}
    }
    return { table: name, rows: count, estimatedRows: estimate };
  });
  const pageSize = Number(db.pragma('page_size', { simple: true }) || 0);
  const pageCount = Number(db.pragma('page_count', { simple: true }) || 0);
  const freelistCount = Number(db.pragma('freelist_count', { simple: true }) || 0);
  const digest = crypto.createHash('sha256').update(JSON.stringify({ tables, pageSize, pageCount, freelistCount })).digest('hex');
  return { tables, pageSize, pageCount, freelistCount, bytes: pageSize * pageCount, digest };
}

function _canonicalDigestRows(rows) {
  const normalized = rows.map((row) => ({
    stableKey: String(row.stableKey || row.stable_key || ''),
    kind: String(row.kind || ''),
    textHash: crypto.createHash('sha256').update(String(row.text || '')).digest('hex'),
  })).sort((left, right) => left.stableKey.localeCompare(right.stableKey));
  return {
    rows: normalized,
    digest: crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex'),
  };
}

function _compareCanonicalItems(expectedItems, actualRows, { allowExtra = false } = {}) {
  const expected = _canonicalDigestRows(expectedItems);
  const actual = _canonicalDigestRows(actualRows);
  const expectedByKey = new Map();
  for (const row of expected.rows) {
    if (!expectedByKey.has(row.stableKey)) expectedByKey.set(row.stableKey, new Set());
    expectedByKey.get(row.stableKey).add(`${row.kind}\0${row.textHash}`);
  }
  const actualByKey = new Map(actual.rows.map((row) => [row.stableKey, row]));
  let missing = 0;
  let extra = 0;
  let changed = 0;
  const missingKeys = [];
  const extraKeys = [];
  const changedKeys = [];
  for (const [key, variants] of expectedByKey) {
    const candidate = actualByKey.get(key);
    if (!candidate) { missing += 1; if (missingKeys.length < 20) missingKeys.push(key); }
    else if (!variants.has(`${candidate.kind}\0${candidate.textHash}`)) {
      changed += 1;
      if (changedKeys.length < 20) changedKeys.push(key);
    }
  }
  for (const key of actualByKey.keys()) if (!expectedByKey.has(key)) {
    extra += 1;
    if (extraKeys.length < 20) extraKeys.push(key);
  }
  return {
    ok: missing === 0 && (allowExtra || extra === 0) && changed === 0,
    expectedCount: expectedByKey.size,
    actualCount: actual.rows.length,
    missing,
    extra,
    changed,
    missingKeys,
    extraKeys,
    changedKeys,
    expectedDigest: expected.digest,
    actualDigest: actual.digest,
  };
}

function _ctmLegacyItemsForShadow(db) {
  if (!_tableExists(db, 'session_message_rows')) return [];
  const items = [];
  let afterId = 0;
  let done = false;
  while (!done) {
    const selected = _selectCtmLegacyBatch(db, {
      afterId,
      limit: 500,
      byteLimit: DEFAULT_MIGRATION_BATCH_BYTES,
    });
    for (const row of selected.rows) {
      const outcome = _ctmLegacyRowOutcome(row, null);
      if (outcome.disposition.action === 'admit') items.push(outcome.item);
    }
    if (selected.rows.length) afterId = Number(selected.rows[selected.rows.length - 1].id);
    done = selected.done;
  }
  return items;
}

function _memdaLegacyItemsForShadow(db) {
  if (!_tableExists(db, 'chat_messages')) return [];
  const items = [];
  let afterRowid = 0;
  let done = false;
  while (!done) {
    const selected = _selectMemdaLegacyBatch(db, {
      afterRowid,
      limit: 500,
      byteLimit: DEFAULT_MIGRATION_BATCH_BYTES,
    });
    for (const row of selected.rows) {
      const outcome = _memdaLegacyRowOutcome(row);
      if (outcome.action === 'admit') items.push(outcome.item);
    }
    if (selected.rows.length) afterRowid = Number(selected.rows[selected.rows.length - 1].legacy_rowid);
    done = selected.done;
  }
  return items;
}

function _shadowComparisonFromTemp(db, actualTable) {
  const actualExists = _tableExists(db, actualTable);
  const expectedCount = Number(db.prepare(`SELECT COUNT(DISTINCT stable_key) AS n
    FROM temp.conversation_shadow_expected_v2`).get().n);
  if (!actualExists) {
    const missingKeys = db.prepare(`SELECT stable_key FROM temp.conversation_shadow_expected_v2
      GROUP BY stable_key ORDER BY stable_key LIMIT 20`).all().map((row) => row.stable_key);
    return {
      ok: expectedCount === 0,
      expectedCount,
      actualCount: 0,
      missing: expectedCount,
      extra: 0,
      changed: 0,
      missingKeys,
      extraKeys: [],
      changedKeys: [],
      expectedDigest: null,
      actualDigest: null,
    };
  }
  const table = _quoteIdentifier(actualTable);
  const missingSql = `FROM (SELECT DISTINCT stable_key FROM temp.conversation_shadow_expected_v2) e
    LEFT JOIN ${table} a ON a.stable_key=e.stable_key WHERE a.stable_key IS NULL`;
  const changedSql = `FROM ${table} a
    WHERE EXISTS (SELECT 1 FROM temp.conversation_shadow_expected_v2 e WHERE e.stable_key=a.stable_key)
      AND NOT EXISTS (SELECT 1 FROM temp.conversation_shadow_expected_v2 e
        WHERE e.stable_key=a.stable_key AND e.kind=a.kind AND e.text_hash=a.content_hash)`;
  const extraSql = `FROM ${table} a LEFT JOIN temp.conversation_shadow_expected_v2 e
    ON e.stable_key=a.stable_key WHERE e.stable_key IS NULL`;
  const missing = Number(db.prepare(`SELECT COUNT(*) AS n ${missingSql}`).get().n);
  const changed = Number(db.prepare(`SELECT COUNT(*) AS n ${changedSql}`).get().n);
  const extra = Number(db.prepare(`SELECT COUNT(DISTINCT a.stable_key) AS n ${extraSql}`).get().n);
  const actualCount = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  const missingKeys = db.prepare(`SELECT e.stable_key ${missingSql} ORDER BY e.stable_key LIMIT 20`)
    .all().map((row) => row.stable_key);
  const changedKeys = db.prepare(`SELECT a.stable_key ${changedSql} ORDER BY a.stable_key LIMIT 20`)
    .all().map((row) => row.stable_key);
  const extraKeys = db.prepare(`SELECT DISTINCT a.stable_key ${extraSql} ORDER BY a.stable_key LIMIT 20`)
    .all().map((row) => row.stable_key);
  const expectedHash = crypto.createHash('sha256');
  for (const row of db.prepare(`SELECT stable_key,kind,text_hash
    FROM temp.conversation_shadow_expected_v2 ORDER BY stable_key,kind,text_hash`).iterate()) {
    _hashCanonicalRecord(expectedHash, row);
  }
  const actualHash = crypto.createHash('sha256');
  for (const row of db.prepare(`SELECT stable_key,kind,text FROM ${table} ORDER BY stable_key`).iterate()) {
    _hashCanonicalRecord(actualHash, row);
  }
  return {
    ok: missing === 0 && changed === 0,
    expectedCount,
    actualCount,
    missing,
    extra,
    changed,
    missingKeys,
    extraKeys,
    changedKeys,
    expectedDigest: expectedHash.digest('hex'),
    actualDigest: actualHash.digest('hex'),
  };
}

function _scanTablesForCanaries(db, tables, canaries) {
  const needles = [...new Set((canaries || []).map(String).filter(Boolean))];
  const hits = [];
  for (const table of tables) {
    if (!_tableExists(db, table)) continue;
    for (const column of _columns(db, table)) {
      for (const canary of needles) {
        try {
          const row = db.prepare(`SELECT 1 FROM ${_quoteIdentifier(table)}
            WHERE instr(CAST(${_quoteIdentifier(column)} AS TEXT),?)>0 LIMIT 1`).get(canary);
          if (row) hits.push({ table, column, canary });
        } catch {}
      }
    }
  }
  return hits;
}

function shadowDatabase(db, { kind = 'ctm', canaries = [] } = {}) {
  const table = kind === 'ctm' ? 'conversation_text_items_v2' : 'conversation_projection_v2';
  db.exec(`DROP TABLE IF EXISTS temp.conversation_shadow_expected_v2;
    CREATE TEMP TABLE conversation_shadow_expected_v2 (
      stable_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      text_hash BLOB NOT NULL,
      PRIMARY KEY(stable_key,kind,text_hash)
    ) WITHOUT ROWID, STRICT;`);
  let comparison;
  try {
    const insert = db.prepare(`INSERT OR IGNORE INTO temp.conversation_shadow_expected_v2
      (stable_key,kind,text_hash) VALUES (?,?,?)`);
    const addItems = db.transaction((items) => {
      for (const item of items) {
        insert.run(item.stableKey, item.kind,
          Buffer.from(contentHash(item.kind, item.text), 'hex'));
      }
    });
    let cursor = 0;
    let done = false;
    while (!done) {
      const selected = kind === 'ctm'
        ? _selectCtmLegacyBatch(db, { afterId: cursor, limit: 500, byteLimit: DEFAULT_MIGRATION_BATCH_BYTES })
        : _selectMemdaLegacyBatch(db, { afterRowid: cursor, limit: 500, byteLimit: DEFAULT_MIGRATION_BATCH_BYTES });
      const items = [];
      for (const row of selected.rows) {
        const outcome = kind === 'ctm' ? _ctmLegacyRowOutcome(row, null) : _memdaLegacyRowOutcome(row);
        if ((kind === 'ctm' ? outcome.disposition.action : outcome.action) === 'admit') items.push(outcome.item);
      }
      // The commit path coalesces re-identified twins onto existing stable keys
      // (ctmStore._coalesceEquivalentItems); the EXPECTED side must apply the same mapping or
      // every coalesced twin becomes a phantom "missing" key.
      if (items.length) addItems(kind === 'ctm' ? ctmStore.resolveCoalescedConversationItems(db, items) : items);
      if (selected.rows.length) {
        const last = selected.rows[selected.rows.length - 1];
        cursor = Number(kind === 'ctm' ? last.id : last.legacy_rowid);
      }
      done = selected.done;
    }
    if (kind === 'ctm') {
      let blobSessionId = '';
      let blobMessageIndex = -1;
      let blobDone = false;
      while (!blobDone) {
        const selected = _selectCtmConversationBlobBatch(db, {
          afterSessionId: blobSessionId,
          afterMessageIndex: blobMessageIndex,
          limit: 500,
          byteLimit: DEFAULT_MIGRATION_BATCH_BYTES,
        });
        const items = [];
        for (const row of selected.rows) items.push(..._ctmConversationBlobOutcome(db, row, null).items);
        // Same equivalence mapping as the legacy-rows loop above.
        if (items.length) addItems(ctmStore.resolveCoalescedConversationItems(db, items));
        if (selected.rows.length) {
          const last = selected.rows[selected.rows.length - 1];
          blobSessionId = String(last.session_id);
          blobMessageIndex = Number(last.message_index);
        }
        blobDone = selected.done;
      }
    }
    comparison = _shadowComparisonFromTemp(db, table);
  } finally {
    db.exec('DROP TABLE IF EXISTS temp.conversation_shadow_expected_v2');
  }
  const canaryHits = _scanTablesForCanaries(db, [table], canaries);
  // CTM's store admits every durable kind (packages/shared/conversation-admission DURABLE_KINDS;
  // v25 widened it from four to eight). Memda's projection only ever holds the four
  // projectable kinds. A row outside its store's own set (e.g. the v27-retired
  // activity_summary) is forbidden.
  const allowedKindsSql = kind === 'ctm'
    ? [...DURABLE_KINDS].map((k) => `'${k}'`).join(',')
    : MEMDA_PROJECTABLE_KINDS_SQL;
  const forbiddenKinds = _tableExists(db, table)
    ? Number(db.prepare(`SELECT COUNT(*) AS n FROM ${_quoteIdentifier(table)}
      WHERE kind NOT IN (${allowedKindsSql})`).get().n)
    : 0;
  return {
    ok: comparison.ok && canaryHits.length === 0 && forbiddenKinds === 0,
    comparison,
    admittedAbsenceGate: canaryHits.length === 0 && forbiddenKinds === 0,
    canaryHits,
    forbiddenKinds,
  };
}

// Drive the keyset walk from the ORIGINS table and
// order by the ORIGINS table's own PRIMARY KEY. `o.stable_key` equals `p.stable_key` under this
// join, so the row set and its order are unchanged, but the planner walks o's primary key instead
// of materialising every remaining `p` row and sorting it (`USE TEMP B-TREE FOR ORDER BY`) on each
// page. The keyset walk keeps the temp B-tree and its sort out of each page, so a page no longer
// materialises and sorts the remaining rows.
const CTM_ORIGIN_ROWS_SQL = "SELECT p.stable_key,p.session_id,p.kind,p.text FROM conversation_projection_origins_v2 o JOIN conversation_projection_v2 p ON p.stable_key=o.stable_key WHERE o.origin=? AND o.stable_key>? ORDER BY o.stable_key LIMIT ?";

function* _ctmOriginStableKeyRows(db, { batchLimit = 500, cancelled = () => false } = {}) {
  const bounded = Math.max(1, Math.min(2000, Number(batchLimit) || 500));
  // Prepared ONCE per walk, never per page.
  const select = db.prepare(CTM_ORIGIN_ROWS_SQL);
  let afterKey = '';
  while (!cancelled()) {
    const rows = select.all('ctm', afterKey, bounded);
    if (!rows.length) return;
    for (const row of rows) yield row;
    afterKey = String(rows[rows.length - 1].stable_key);
    if (rows.length < bounded) return;
  }
}

// Every keyset-paged statement this module prepares, for the EXPLAIN QUERY PLAN
// meta-test (packages/ctm/tests/conversation-storage-verify-cost.test.js).
function _keysetQueriesForTest() {
  return [
    { name: '_ctmOriginStableKeyRows', sql: CTM_ORIGIN_ROWS_SQL, params: ['ctm', '', 500], db: 'memda' },
  ];
}

function shadowCtmToMemda(ctmDb, memdaDb, {
  canaries = [], batchLimit = 500, allowCtmLag = false, shouldCancel = null,
} = {}) {
  // The background verifyMemdaProjection op runs this
  // on a live boot's worker thread, so it must yield to the SAME cooperative cancellation
  // contract rebuildMemdaFromCtm already honors (see that function's `cancelled()` closure).
  // It is threaded into every stream below (each checks it at its PAGE boundary) and into the
  // CTM-origin pass -- cheap, and it keeps a cancelled verify from walking the whole corpus to reach
  // a verdict nobody will read.
  const cancelled = () => typeof shouldCancel === 'function' && !!shouldCancel();
  // The CTM side is a RE-ITERABLE SOURCE, not one materialised array --
  // it is consumed by both comparisons below, each call returning a fresh paged generator, so at
  // most one page of CTM rows is ever retained (the array this replaces materialised the whole CTM
  // side in memory). `unplacedCtmCount` is a count, never a materialisation.
  // reconcile-converge: the set is "the projectable CTM items rebuildMemdaFromCtm projects" --
  // PLACED items, one shared definition (tools/conversation-storage-v2-placement.js), so an item
  // with no placement row can never read as missing on a verify no rebuild could satisfy.
  const ctmSource = () => placement.placedProjectableRows(ctmDb, { batchLimit, cancelled });
  const comparison = _compareStableKeyStreams(
    ctmSource(),
    _stableKeyRows(memdaDb, 'conversation_projection_v2', { batchLimit, cancelled }),
    { allowExtra: true, allowMissing: allowCtmLag },
  );
  if (cancelled()) return { ok: false, cancelled: true, source: 'ctm-v2' };
  const unplacedCtmCount = placement.countUnplacedProjectableItems(ctmDb);
  // Native Memda projections are valid extras, but a CTM-origin row absent from
  // current CTM authority proves the two stores diverged (for example after an
  // in-place CTM database restore).
  const { comparison: originComparison, preservedCtmCount } = pruneKeep.compareCtmOriginRows(ctmDb, { compare: _compareStableKeyStreams,
    ctmSource, originSource: () => _ctmOriginStableKeyRows(memdaDb, { batchLimit, cancelled }), kindsSql: MEMDA_PROJECTABLE_KINDS_SQL, batchLimit, cancelled });
  if (cancelled()) return { ok: false, cancelled: true, source: 'ctm-v2' };
  const canaryHits = _scanTablesForCanaries(memdaDb, ['conversation_projection_v2'], canaries);
  return {
    ok: comparison.ok && originComparison.ok && canaryHits.length === 0,
    comparison,
    originComparison, preservedCtmCount,
    unplacedCtmCount,
    admittedAbsenceGate: canaryHits.length === 0,
    canaryHits,
    forbiddenKinds: 0,
    source: 'ctm-v2',
  };
}


function scanFileForCanaries(filePath, canaries) {
  const needles = [...new Set((canaries || []).map((value) => Buffer.from(String(value))).filter((value) => value.length))];
  if (!needles.length) return [];
  const hits = new Set();
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  const overlapBytes = Math.max(0, ...needles.map((needle) => needle.length - 1));
  let tail = Buffer.alloc(0);
  const handle = fs.openSync(filePath, 'r');
  try {
    while (hits.size < needles.length) {
      const bytesRead = fs.readSync(handle, chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      const window = tail.length
        ? Buffer.concat([tail, chunk.subarray(0, bytesRead)])
        : chunk.subarray(0, bytesRead);
      for (const needle of needles) {
        if (!hits.has(needle.toString()) && window.indexOf(needle) >= 0) hits.add(needle.toString());
      }
      tail = overlapBytes > 0
        ? Buffer.from(window.subarray(Math.max(0, window.length - overlapBytes)))
        : Buffer.alloc(0);
    }
  } finally { fs.closeSync(handle); }
  return needles.map((needle) => needle.toString()).filter((needle) => hits.has(needle));
}

function _hashFileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  const handle = fs.openSync(filePath, 'r');
  try {
    while (true) {
      const bytesRead = fs.readSync(handle, chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally { fs.closeSync(handle); }
  return hash.digest('hex');
}

function _openDatabase(dbPath, options = {}) {
  const Database = requireCtmDependency('better-sqlite3');
  return new Database(dbPath, options);
}

function _writeJsonAtomic(destination, value) {
  const target = path.resolve(String(destination || ''));
  if (!destination || target === path.parse(target).root) throw new Error('an explicit report path is required');
  _ensurePrivateDir(path.dirname(target));
  const temporary = `${target}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  const handle = fs.openSync(temporary, 'r');
  try { fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
  fs.renameSync(temporary, target);
  try {
    const directory = fs.openSync(path.dirname(target), 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  } catch {}
}

function _copyDatabaseForRollback(db, destination) {
  const target = path.resolve(String(destination || ''));
  if (!destination || target === path.parse(target).root || fs.existsSync(target)) {
    throw new Error('legacy rollback backup must be a new explicit file');
  }
  _ensurePrivateDir(path.dirname(target));
  try { db.pragma('wal_checkpoint(FULL)'); } catch {}
  db.prepare('VACUUM INTO ?').run(target);
  _applyPrivateDatabaseMetadata(target, db.name);
  const backup = _openDatabase(target, { readonly: true, fileMustExist: true });
  let integrity;
  try { integrity = backup.pragma('integrity_check'); } finally { backup.close(); }
  const ok = integrity.length === 1 && String(integrity[0].integrity_check || '').toLowerCase() === 'ok';
  if (!ok) throw new Error('legacy rollback backup failed integrity verification');
  return {
    path: target,
    bytes: fs.statSync(target).size,
    sha256: _hashFileSha256(target),
    verified: true,
  };
}

function _fsyncFile(filePath) {
  const handle = fs.openSync(filePath, 'r');
  try { fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
}

function _fsyncDirectory(dirPath) {
  try {
    const handle = fs.openSync(dirPath, 'r');
    try { fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
  } catch {}
}

function _applyPrivateDatabaseMetadata(filePath, sourcePath = '') {
  fs.chmodSync(filePath, 0o600);
  if (!sourcePath || !fs.existsSync(sourcePath)) return;
  const source = fs.statSync(sourcePath);
  try { fs.chownSync(filePath, source.uid, source.gid); }
  catch (error) {
    if (!['EPERM','ENOSYS','EINVAL'].includes(error?.code)) throw error;
  }
}

function recoverInterruptedCompaction(dbPath) {
  const target = path.resolve(String(dbPath || ''));
  if (!dbPath || target === path.parse(target).root) {
    throw new Error('compaction recovery requires an explicit database path');
  }
  if (fs.existsSync(target)) return { result: 'live_present', path: target };
  const directory = path.dirname(target);
  if (!fs.existsSync(directory)) return { result: 'nothing_to_recover', path: target };
  const prefix = `${path.basename(target)}.retired-`;
  const retired = fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.startsWith(prefix))
    .map((entry) => path.join(directory, entry.name));
  if (retired.length === 0) return { result: 'nothing_to_recover', path: target };
  if (retired.length !== 1) {
    const error = new Error('multiple retired database candidates require manual recovery');
    error.code = 'conversation_migration_recovery_ambiguous';
    throw error;
  }
  const candidate = retired[0];
  const check = _openDatabase(candidate, { readonly: true, fileMustExist: true });
  let integrity;
  try { integrity = check.pragma('integrity_check', { simple: true }); }
  finally { check.close(); }
  if (String(integrity).toLowerCase() !== 'ok') {
    const error = new Error('retired database failed integrity verification');
    error.code = 'conversation_migration_recovery_invalid';
    throw error;
  }
  fs.renameSync(candidate, target);
  _applyPrivateDatabaseMetadata(target);
  _fsyncDirectory(directory);
  return { result: 'restored_retired', path: target, restoredFrom: candidate };
}

function compactDatabaseFile(dbPath, {
  kind = 'ctm', canaries = [], scanFile = scanFileForCanaries,
  allowRetainedCtmHistoryRows = false,
} = {}) {
  const target = path.resolve(String(dbPath || ''));
  if (!dbPath || target === path.parse(target).root || !fs.existsSync(target)) {
    throw new Error('compact requires an explicit existing database file');
  }
  const suffix = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const compactPath = `${target}.compact-${suffix}`;
  const retiredPath = `${target}.retired-${suffix}`;
  const sourceStat = fs.statSync(target);
  const beforeBytes = sourceStat.size;
  const source = _openDatabase(target);
  let copy;
  try {
    try { source.pragma('wal_checkpoint(TRUNCATE)'); } catch {}
    copy = createCleanDatabaseCopy(source, compactPath, {
      kind, canaries, allowRetainedCtmHistoryRows,
    });
  } finally { source.close(); }
  _fsyncFile(compactPath);
  for (const sidecar of [`${target}-wal`, `${target}-shm`]) {
    try { fs.unlinkSync(sidecar); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
  fs.copyFileSync(target, retiredPath, fs.constants.COPYFILE_EXCL);
  _applyPrivateDatabaseMetadata(retiredPath, target);
  _fsyncFile(retiredPath);
  try {
    // On POSIX this atomically replaces the live pathname, so there is never a
    // crash window in which the service can mistake an interrupted swap for a
    // fresh install. Platforms that cannot replace an existing file fail closed;
    // the original live file and verified retired copy both remain available.
    fs.renameSync(compactPath, target);
  } catch (error) {
    try { fs.unlinkSync(retiredPath); } catch {}
    throw error;
  }
  _applyPrivateDatabaseMetadata(target, retiredPath);
  _fsyncDirectory(path.dirname(target));
  let verification;
  let binaryCanaryHits;
  try {
    const replacement = _openDatabase(target, { readonly: true, fileMustExist: true });
    try {
      verification = verifyDatabase(replacement, {
        kind, canaries, allowRetainedCtmHistoryRows,
      });
    }
    finally { replacement.close(); }
    binaryCanaryHits = scanFile(target, canaries);
    if (!verification.ok || binaryCanaryHits.length) throw new Error('compact replacement verification failed');
  } catch (error) {
    const failedPath = `${compactPath}.failed`;
    try { fs.renameSync(target, failedPath); } catch {}
    fs.renameSync(retiredPath, target);
    _fsyncDirectory(path.dirname(target));
    try { fs.unlinkSync(failedPath); } catch {}
    throw error;
  }
  fs.unlinkSync(retiredPath);
  _fsyncDirectory(path.dirname(target));
  return {
    path: target,
    beforeBytes,
    afterBytes: fs.statSync(target).size,
    verification,
    binaryCanaryHits,
    copyBytes: copy.bytes,
  };
}
// @a4-epilogue-begin
srv.$provide({
  get scanDatabaseForCanaries() { return scanDatabaseForCanaries; },
  get _sanitizeMemdaBaselineEmptyColumns() { return _sanitizeMemdaBaselineEmptyColumns; },
  get inspectDatabaseAbsence() { return inspectDatabaseAbsence; },
  get verifyDatabase() { return verifyDatabase; },
  get createCleanDatabaseCopy() { return createCleanDatabaseCopy; },
  get createVerifiedCleanBackupFromFile() { return createVerifiedCleanBackupFromFile; },
  get inventoryDatabase() { return inventoryDatabase; },
  get _ctmLegacyItemsForShadow() { return _ctmLegacyItemsForShadow; },
  get shadowDatabase() { return shadowDatabase; },
  get _ctmOriginStableKeyRows() { return _ctmOriginStableKeyRows; },
  get _keysetQueriesForTest() { return _keysetQueriesForTest; },
  get shadowCtmToMemda() { return shadowCtmToMemda; },
  get scanFileForCanaries() { return scanFileForCanaries; }, get _openDatabase() { return _openDatabase; },
  get _writeJsonAtomic() { return _writeJsonAtomic; },
  get _copyDatabaseForRollback() { return _copyDatabaseForRollback; },
  get recoverInterruptedCompaction() { return recoverInterruptedCompaction; },
  get compactDatabaseFile() { return compactDatabaseFile; },
}, 'ffffffffffffffffff');
}; // @a4-epilogue-end
