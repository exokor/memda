'use strict';
const S = require('../state');
const CONTRACT_VERSION = 3;
const PROOF_VERSION = 1;
const DEFAULT_MAX_SOURCE_ROWS = 200;
const HISTORY_VIEW = 'conversation-v3';
const HISTORY_VIEW_OBSERVATION_SCOPE = 'history-view-observation';
const NAMESPACE_READ_FAILED = 'namespace_read_failed';



function _hasTable(db, name) {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name));
}

function _hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all()
    .some((row) => String(row.name || '') === column);
}

function _v2State(db, sessionId) {
  const rows = db.prepare(`SELECT
      COUNT(*) AS durable_row_count,
      COALESCE(MAX(i.item_id), -1) AS max_message_index
    FROM conversation_text_items_v2 i
    JOIN conversation_item_placement_v2 p
      ON p.session_id=i.session_id AND p.stable_key=i.stable_key
    WHERE i.session_id=? AND p.visible=1`).get(sessionId) || {};
  const outbox = _hasTable(db, 'conversation_projection_outbox_v2')
    ? db.prepare(`SELECT
        COALESCE(MAX(event_id), 0) AS content_epoch,
        COALESCE(MAX(CASE WHEN change_kind IN ('placement', 'deleted') THEN event_id END), 0)
          AS range_epoch
      FROM conversation_projection_outbox_v2 WHERE session_id=?`).get(sessionId) || {}
    : {};
  const maxRow = db.prepare(`SELECT i.stable_key
    FROM conversation_text_items_v2 i
    JOIN conversation_item_placement_v2 p
      ON p.session_id=i.session_id AND p.stable_key=i.stable_key
    WHERE i.session_id=? AND p.visible=1
    ORDER BY p.position_key DESC, i.stable_key DESC LIMIT 1`).get(sessionId);
  const maxMessageIndex = Number(rows.max_message_index ?? -1);
  return {
    sourceKind: 'v2',
    contentEpoch: Math.max(0, Number(outbox.content_epoch || 0), maxMessageIndex),
    rangeEpoch: Math.max(0, Number(outbox.range_epoch || 0)),
    projectionState: 'ready',
    orderKeyState: 'complete',
    phase: '',
    uuidDebt: 0,
    orderKeyDebt: 0,
    durableRowCount: Math.max(0, Number(rows.durable_row_count || 0)),
    maxMessageIndex,
    maxRowUuid: String(maxRow?.stable_key || ''),
    ready: true,
  };
}

// Conversation-view: v2 (conversation_text_items_v2 +
// conversation_item_placement_v2) is the only history source this reader knows how
// to serve. v23 dropped the legacy row table and db.js refuses its DDL, so the
// `conversation_projection_state`/`conversation_reindex_debt`/row-table debt branch
// this used to fall back to when v2 wasn't ready is gone — there is no downgrade path
// left to gate behind a flag or a test-env visible-row count.
function _state(db, sessionId) {
  return _v2State(db, sessionId);
}

function _edge(row) {
  if (!row) return null;
  return { orderKey: String(row.order_key || ''), rowUuid: String(row.message_uuid || '') };
}

function _whereForDirection(direction, edge) {
  if (!edge) return { sql: '', args: [], order: 'DESC' };
  if (direction === 'older') return {
    sql: 'AND (order_key < ? OR (order_key = ? AND message_uuid < ?))',
    args: [edge.orderKey, edge.orderKey, edge.rowUuid],
    order: 'DESC',
  };
  const uuidOperator = direction === 'range' ? '>=' : '>';
  return {
    sql: `AND (order_key > ? OR (order_key = ? AND message_uuid ${uuidOperator} ?))`,
    args: [edge.orderKey, edge.orderKey, edge.rowUuid],
    order: 'ASC',
  };
}

// sourceKind is always 'v2' now (see _useV2History) — the parameter stays so callers
// that still thread state.sourceKind through (readConversationV3Diagnostics, buildConversationPageV3)
// need no further changes, but there is only one query shape left to run.
// ONE index-only COUNT per page, never per row and never per boundary.
//
// The 0-based position of a row among the session's VISIBLE rows, in the one
// order every v2 reader uses, is inherently "how many rows are on one side of
// it" -- so the only thing that can be bounded is WHICH side gets counted. CTM
// serves conversations newest-first (the default fetch, and `older` paging walks
// backwards from the end), so the rows AFTER a page are the small side for the
// overwhelmingly common request, while the rows before it are the ~whole session.
// Counting the far side of a 100k-row session on every page fetch is what this
// avoids. Both forms are exact; `durableRowCount` is already in `state`, so
// deriving from the tail costs no extra query.
//
// Counted rows must be the SAME population `_v2State`,
// `_sourceRows`, and `_boundaryRow` already use to define "this session's
// timeline" -- a placement row JOINED to its items row, both visible. A
// placement row can outlive its item (v25's migration runs the whole ladder
// with `foreign_keys=OFF`, see lib/migrations/v25-conversation-provenance.js,
// so a crash mid-migration can leave one side written without the other) and
// counting `conversation_item_placement_v2` alone then counts a row nothing
// else in this file treats as part of the session, drifting every ordinal
// after it. The join keeps this an index-only range count: SQLite can still
// walk `conversation_item_placement_v2`'s `(session_id, position_key)` index
// and only reaches into `conversation_text_items_v2` for the tiny number of
// candidate rows the range actually names, not a whole-table scan.
function _countPlacementsBefore(db, sessionId, orderKey, stableKey) {
  return Number(db.prepare(`SELECT COUNT(*) AS n
    FROM conversation_item_placement_v2 p
    JOIN conversation_text_items_v2 i
      ON i.session_id=p.session_id AND i.stable_key=p.stable_key
    WHERE p.session_id=? AND p.visible=1
      AND (p.position_key < ? OR (p.position_key = ? AND p.stable_key < ?))`)
    .get(sessionId, orderKey, orderKey, stableKey)?.n || 0);
}

function _countPlacementsAfter(db, sessionId, orderKey, stableKey) {
  return Number(db.prepare(`SELECT COUNT(*) AS n
    FROM conversation_item_placement_v2 p
    JOIN conversation_text_items_v2 i
      ON i.session_id=p.session_id AND i.stable_key=p.stable_key
    WHERE p.session_id=? AND p.visible=1
      AND (p.position_key > ? OR (p.position_key = ? AND p.stable_key > ?))`)
    .get(sessionId, orderKey, orderKey, stableKey)?.n || 0);
}

function _pageBaseOrdinal(db, sessionId, rows, totalRows) {
  const total = Number(totalRows);
  if (Number.isFinite(total) && total >= rows.length) {
    const last = rows[rows.length - 1];
    const after = _countPlacementsAfter(db, sessionId,
      String(last.order_key || ''), String(last.message_uuid || ''));
    return Math.max(0, total - after - rows.length);
  }
  const first = rows[0];
  return _countPlacementsBefore(db, sessionId,
    String(first.order_key || ''), String(first.message_uuid || ''));
}

function _sourceRows(db, sessionId, direction, edge, limit, totalRows) {
  const clause = _whereForDirection(direction, edge);
  const rows = db.prepare(`SELECT * FROM (
      SELECT i.item_id AS message_index,
        -- Conversation-view: a non-human user row is stored as
        -- context_note, not dropped, and it is still a USER-role row.
        CASE WHEN i.kind IN ('user_prompt','context_note') THEN 'user' ELSE 'assistant' END AS role,
        i.text, i.created_at_ms, i.stable_key AS message_uuid,
        p.position_key AS order_key, i.turn_id, i.kind, i.provenance, i.provider, i.model,
        1 AS durable_v2
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
      WHERE i.session_id=? AND p.visible=1
    ) WHERE 1=1 ${clause.sql}
    ORDER BY order_key ${clause.order}, message_uuid ${clause.order}
    LIMIT ?`).all(sessionId, ...clause.args, limit);
  if (clause.order === 'DESC') rows.reverse();
  // item_id is a database-wide primary key; publishing it as this session's
  // index let two interleaved sessions mint indexes from one global sequence,
  // so no consumer could resolve a record back to a position in THIS session.
  // Stamp the true session-relative ordinal instead (`message_index` below).
  if (rows.length) {
    const base = _pageBaseOrdinal(db, sessionId, rows, totalRows);
    for (let index = 0; index < rows.length; index += 1) {
      rows[index].item_id = rows[index].message_index;
      rows[index].message_index = base + index;
    }
  }
  return rows;
}

function _exists(db, sessionId, edge, direction) {
  if (!edge) return false;
  const operator = direction === 'older' ? '<' : '>';
  const sql = `SELECT 1 FROM conversation_text_items_v2 i
     JOIN conversation_item_placement_v2 p
       ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id=? AND p.visible=1 AND (p.position_key ${operator} ?
       OR (p.position_key=? AND i.stable_key ${operator} ?)) LIMIT 1`;
  return Boolean(db.prepare(sql).get(sessionId, edge.orderKey, edge.orderKey, edge.rowUuid));
}

function _boundaryRow(db, sessionId, order, totalRows) {
  const direction = order === 'DESC' ? 'DESC' : 'ASC';
  const row = db.prepare(`SELECT i.stable_key AS message_uuid,
      p.position_key AS order_key, i.item_id
    FROM conversation_text_items_v2 i
    JOIN conversation_item_placement_v2 p
      ON p.session_id=i.session_id AND p.stable_key=i.stable_key
    WHERE i.session_id=? AND p.visible=1
    ORDER BY p.position_key ${direction}, i.stable_key ${direction} LIMIT 1`).get(sessionId) || null;
  if (!row) return null;
  // A BOUNDARY needs no count at all: the first visible row of the session is
  // ordinal 0 and the last is durableRowCount-1, by definition of the ordinal.
  const total = Number(totalRows);
  row.message_index = direction === 'DESC' && Number.isFinite(total) ? Math.max(0, total - 1) : 0;
  return row;
}

function _cursor(common, direction, edge, turnContinuation = null) {
  return edge ? S.Cursor.encodeConversationPageCursorV3({
    ...common, direction, edge, turnContinuation,
  }) : null;
}

function _coverageCount(record) {
  if (record?.historySpan) return Math.max(0, Number(record.historySpan.sourceRowCount) || 0);
  return String(record?.recordKey || '').startsWith('row:') ? 1 : 0;
}

function _emptyEnvelope(sessionId, timeline, state, status, reason = '') {
  return {
    contractVersion: CONTRACT_VERSION,
    timeline,
    rowHwm: {
      contentEpoch: state.contentEpoch,
      rangeEpoch: state.rangeEpoch,
      durableRowCount: state.durableRowCount,
      // NOTE: rowHwm is a WATERMARK, and `indexSpace` names ITS space -- on v2 it
      // is MAX(item_id), the database-wide primary key, which only ever moves
      // forward and is compared, never used as an offset. The records' own
      // historyIndex/messageIndex are in a different space: this session's
      // 0-based ordinal (see _sourceRows). Do not compare the two.
      maxMessageIndex: state.maxMessageIndex,
      maxRowUuid: state.maxRowUuid,
      indexSpace: state.sourceKind === 'v2' ? 'global-item-id' : 'dense-message-index',
    },
    records: [],
    page: {
      direction: 'range', olderCursor: null, newerCursor: null, residualCursor: null,
      hasOlder: false, hasNewer: false, sourceRowCount: 0, visibleRecordCount: 0,
      coveredSourceRowCount: 0, excludedSourceRowCount: 0, residualSourceRowCount: 0,
      lowerBound: null, upperBound: null, proofVersion: PROOF_VERSION,
    },
    migration: {
      orderKeyState: state.orderKeyState,
      phase: state.phase || null,
      uuidDebt: state.uuidDebt,
      orderKeyDebt: state.orderKeyDebt,
    },
    result: { status, ...(reason ? { reason } : {}) },
    requestedSessionId: sessionId,
  };
}

function _timelineId(sessionId, sourceKind) {
  return `session:${sessionId}:${sourceKind === 'v2' ? 'text-v2-v3' : 'rows-v3'}`;
}

function buildConversationPageV3(db, options = {}, historyReaderContext = null) {
  const startedAt = performance.now();
  let queryMs = 0;
  const query = (operation) => {
    const queryStartedAt = performance.now();
    try {
      return operation();
    } finally {
      queryMs += performance.now() - queryStartedAt;
    }
  };
  // The optional third argument is the ONLY observation authority. Capture it
  // exactly ONCE, through the existing descriptor-safe leaf and before this function prepares any
  // SQL, so a caller that later mutates (or forges) its own object cannot move the boot id.
  const readerBootId = S.captureHistoryReaderContext(historyReaderContext);
  const run = db.transaction(() => {
    const sessionId = String(options.sessionId || '').trim();
    const rowSourceId = String(options.rowSourceId || sessionId).trim();
    // The getter context is built ONCE, from the boot captured before any
    // SQL and the ACTUAL row source normalized just above, and is frozen own data.
    // sessionId/rowSourceId were captured at this entry, so both the content queries below and this
    // context use the same locals even if the caller mutates its options while the read is in
    // flight. An invalid or missing boot yields null: no authority, no identity read, no new field.
    const readerContext = readerBootId
      ? Object.freeze({
        serverBootId: readerBootId.serverBootId, canonicalSessionId: rowSourceId, view: HISTORY_VIEW,
      })
      : null;
    const mode = options.mode === 'turns' ? 'turns' : 'messages';
    const direction = ['older', 'newer', 'range'].includes(options.direction)
      ? options.direction : 'range';
    const limit = Math.max(1, Math.min(S.Cursor.MAX_PAGE_SIZE, Number(options.limit) || 200));
    const maxSourceRows = Math.max(1, Math.min(S.Cursor.MAX_PAGE_SIZE,
      Number(options.maxSourceRows) || DEFAULT_MAX_SOURCE_ROWS));
    const maxBytes = Math.max(1024, Number(options.maxBytes) || S.DEFAULT_MAX_BYTES);
    // Compose the OPTIONAL namespace getter with the envelope this callback
    // just built -- same handle, same caller-owned snapshot, and only after eligible content
    // exists. The page, its status, its records and its cursors are never altered by this step; it
    // only gains one own conditional field. Content/cursor/serialization/transaction faults keep
    // their unchanged old throw path.
    const finish = (response) => {
      const status = response.result.status;
      const invalidated = status === 'range-invalidated';
      if (!invalidated && status !== 'ready' && status !== 'syncing') return response;
      if (!readerContext) return response;
      const field = invalidated ? 'resumeHistoryViewProof' : 'historyViewProof';
      const errorField = invalidated ? 'resumeHistoryViewProofError' : 'historyViewProofError';
      let proof;
      try {
        // The optional read is accounted for through the existing query(operation) timer, so
        // queryMs/renderMs keep describing the work this call actually did. Timing stays in
        // `options.timing`, never in the body.
        proof = query(() => S.readHistoryViewProof(db, readerContext)).proof;
      } catch (error) {
        // The optional getter is the only failure absorbed here, and only while the caller's
        // snapshot is still live. A lost snapshot is not an observation failure: rethrow the SAME
        // Error, never reopen a transaction, and never let a later owned COMMIT replace the fault.
        if (db.inTransaction !== true) throw error;
        S.errorSink.report(HISTORY_VIEW_OBSERVATION_SCOPE, error);
        response[field] = null;
        response[errorField] = NAMESPACE_READ_FAILED;
        return response;
      }
      response[field] = proof;
      return response;
    };
    const state = query(() => _state(db, rowSourceId));
    const timeline = {
      id: _timelineId(rowSourceId, state.sourceKind),
      contentEpoch: state.contentEpoch,
      rangeEpoch: state.rangeEpoch,
    };
    if (!state.ready) {
      return finish(_emptyEnvelope(sessionId, timeline, state, 'upgrading', 'row-key-migration'));
    }

    let decoded = null;
    if (options.cursor) {
      const validation = S.Cursor.validateConversationPageCursorV3(options.cursor, {
        sessionId: rowSourceId,
        timelineId: timeline.id,
        rangeEpoch: state.rangeEpoch,
        mode,
        direction,
      });
      if (!validation.ok) {
        return finish(_emptyEnvelope(sessionId, timeline, state,
          validation.error === 'stale_cursor' ? 'range-invalidated' : 'error',
          validation.field || validation.error));
      }
      decoded = validation.cursor;
    }

    const sourceLimit = mode === 'turns'
      ? Math.min(S.Cursor.MAX_PAGE_SIZE, maxSourceRows + 1)
      : Math.min(limit, maxSourceRows);
    const scopeRows = query(() => _sourceRows(
      db, rowSourceId, direction, decoded?.edge || null, sourceLimit, state.durableRowCount,
    ));
    let coveredRows = mode === 'turns'
      ? S._turnWindow(scopeRows, direction, limit, rowSourceId)
      : scopeRows;
    let residualRows = [];
    if (coveredRows.length > maxSourceRows) {
      if (direction === 'newer') {
        residualRows = coveredRows.slice(maxSourceRows);
        coveredRows = coveredRows.slice(0, maxSourceRows);
      } else {
        residualRows = coveredRows.slice(0, coveredRows.length - maxSourceRows);
        coveredRows = coveredRows.slice(coveredRows.length - maxSourceRows);
      }
    }

    let records = S._projectRows(coveredRows, rowSourceId, options);

    // Serialized-byte bounding is source aware. Remove complete trailing source records and
    // account for them as residual work; never slice the projected record array in the browser.
    while (records.length > 1 && Buffer.byteLength(JSON.stringify(records)) > maxBytes) {
      const removed = direction === 'newer' ? coveredRows.pop() : coveredRows.shift();
      if (removed) {
        if (direction === 'newer') residualRows.unshift(removed);
        else residualRows.push(removed);
      }
      records = S._projectRows(coveredRows, rowSourceId, options);
    }

    const lower = _edge(coveredRows[0]);
    const upper = _edge(coveredRows[coveredRows.length - 1]);
    const common = { sessionId: rowSourceId, timelineId: timeline.id, rangeEpoch: state.rangeEpoch, mode };
    const turnContinuation = mode === 'turns' && residualRows.length
      ? { partial: true, lowerRowUuid: lower?.rowUuid || '', upperRowUuid: upper?.rowUuid || '' }
      : null;
    const coveredSourceRowCount = records.reduce((sum, record) => sum + _coverageCount(record), 0);
    const excludedSourceRowCount = Math.max(0, coveredRows.length - coveredSourceRowCount);
    const residualSourceRowCount = residualRows.length;
    const sourceRowCount = coveredRows.length + residualSourceRowCount;
    const residualLower = _edge(residualRows[0]);
    const residualUpper = _edge(residualRows[residualRows.length - 1]);
    const residualDirection = direction === 'newer' ? 'newer' : 'older';
    const residualCursor = residualRows.length
      ? _cursor(common, residualDirection,
        residualDirection === 'newer' ? upper : lower, turnContinuation)
      : null;
    if (coveredSourceRowCount + excludedSourceRowCount + residualSourceRowCount !== sourceRowCount) {
      return finish(_emptyEnvelope(sessionId, timeline, state, 'error', 'coverage-proof-invalid'));
    }
    const hasOlder = query(() => _exists(db, rowSourceId, lower, 'older', state.sourceKind));
    const hasNewer = query(() => _exists(db, rowSourceId, upper, 'newer', state.sourceKind));
    return finish({
      contractVersion: CONTRACT_VERSION,
      timeline,
      rowHwm: {
        contentEpoch: state.contentEpoch,
        rangeEpoch: state.rangeEpoch,
        durableRowCount: state.durableRowCount,
        maxMessageIndex: state.maxMessageIndex,
        maxRowUuid: state.maxRowUuid,
        indexSpace: state.sourceKind === 'v2' ? 'global-item-id' : 'dense-message-index',
      },
      records,
      page: {
        mode,
        direction,
        rangeCursor: _cursor(common, 'range', lower),
        olderCursor: hasOlder ? _cursor(common, 'older', lower) : null,
        newerCursor: hasNewer ? _cursor(common, 'newer', upper) : null,
        residualCursor,
        hasOlder,
        hasNewer,
        sourceRowCount,
        visibleRecordCount: records.length,
        coveredSourceRowCount,
        excludedSourceRowCount,
        residualSourceRowCount,
        lowerBound: coveredRows[0] ? {
          rowUuid: lower.rowUuid, orderKey: lower.orderKey,
          messageIndex: Number(coveredRows[0].message_index),
        } : null,
        upperBound: coveredRows.length ? {
          rowUuid: upper.rowUuid, orderKey: upper.orderKey,
          messageIndex: Number(coveredRows[coveredRows.length - 1].message_index),
        } : null,
        proofVersion: PROOF_VERSION,
        ...(residualCursor ? { gaps: [{
          reason: 'bounded-response',
          lowerBound: {
            rowUuid: residualLower.rowUuid, orderKey: residualLower.orderKey,
            messageIndex: Number(residualRows[0].message_index),
          },
          upperBound: {
            rowUuid: residualUpper.rowUuid, orderKey: residualUpper.orderKey,
            messageIndex: Number(residualRows[residualRows.length - 1].message_index),
          },
          rangeCursor: residualCursor,
        }] } : {}),
        ...(turnContinuation ? { turnContinuation } : {}),
      },
      migration: {
        orderKeyState: state.orderKeyState,
        phase: state.phase || null,
        uuidDebt: state.uuidDebt,
        orderKeyDebt: state.orderKeyDebt,
      },
      result: { status: options.syncing === true ? 'syncing' : 'ready' },
      requestedSessionId: sessionId,
      rowSourceId,
    });
  });
  const result = run();
  if (options.timing && typeof options.timing === 'object') {
    const workerMs = Math.max(0, performance.now() - startedAt);
    options.timing.queryMs = Math.max(0, queryMs);
    options.timing.renderMs = Math.max(0, workerMs - queryMs);
    options.timing.workerMs = workerMs;
  }
  return result;
}

function readConversationV3Diagnostics(db, sessionIdValue) {
  const sessionId = String(sessionIdValue || '').trim();
  const state = _state(db, sessionId);
  const lower = _boundaryRow(db, sessionId, 'ASC', state.durableRowCount);
  const upper = _boundaryRow(db, sessionId, 'DESC', state.durableRowCount);
  const hasMigrationDebt = _hasTable(db, 'conversation_reindex_debt');
  const migrationRecordedAt = hasMigrationDebt
    && _hasColumn(db, 'conversation_reindex_debt', 'recorded_at');
  const migrationDebt = hasMigrationDebt
    ? db.prepare(`SELECT phase, COUNT(*) AS session_count,
        ${migrationRecordedAt ? 'MIN(recorded_at)' : 'NULL'} AS oldest_recorded_at
        FROM conversation_reindex_debt GROUP BY phase ORDER BY phase`).all()
    : [];
  const bound = (row) => row ? {
    rowUuid: String(row.message_uuid || ''),
    orderKey: String(row.order_key || ''),
    messageIndex: Number(row.message_index),
  } : null;
  return {
    contractVersion: CONTRACT_VERSION,
    timelineId: _timelineId(sessionId, state.sourceKind),
    contentEpoch: state.contentEpoch,
    rangeEpoch: state.rangeEpoch,
    durableRowCount: state.durableRowCount,
    migration: {
      ready: state.ready,
      orderKeyState: state.orderKeyState,
      phase: state.phase || null,
      uuidDebt: state.uuidDebt,
      orderKeyDebt: state.orderKeyDebt,
    },
    migrationDebt: {
      byState: Object.fromEntries(migrationDebt.map(row => [
        String(row.phase || 'unknown'), Math.max(0, Number(row.session_count || 0)),
      ])),
      oldestAgeMs: migrationDebt.reduce((oldest, row) => {
        const recordedAt = Date.parse(String(row.oldest_recorded_at || ''));
        return Number.isFinite(recordedAt) ? Math.max(oldest, Date.now() - recordedAt) : oldest;
      }, 0),
    },
    migrationMetrics: {
      conversation_v3_migration_debt_sessions: Object.fromEntries(migrationDebt.map(row => [
        String(row.phase || 'unknown'), Math.max(0, Number(row.session_count || 0)),
      ])),
      conversation_v3_migration_oldest_debt_age_ms: migrationDebt.reduce((oldest, row) => {
        const recordedAt = Date.parse(String(row.oldest_recorded_at || ''));
        return Number.isFinite(recordedAt) ? Math.max(oldest, Date.now() - recordedAt) : oldest;
      }, 0),
    },
    bounds: { lower: bound(lower), upper: bound(upper) },
  };
}
exports._hasTable = _hasTable;
exports._hasColumn = _hasColumn;
exports._v2State = _v2State;
exports._state = _state;
exports._edge = _edge;
exports._whereForDirection = _whereForDirection;
exports._countPlacementsBefore = _countPlacementsBefore;
exports._countPlacementsAfter = _countPlacementsAfter;
exports._pageBaseOrdinal = _pageBaseOrdinal;
exports._sourceRows = _sourceRows;
exports._exists = _exists;
exports._boundaryRow = _boundaryRow;
exports._cursor = _cursor;
exports._coverageCount = _coverageCount;
exports._emptyEnvelope = _emptyEnvelope;
exports._timelineId = _timelineId;
exports.buildConversationPageV3 = buildConversationPageV3;
exports.readConversationV3Diagnostics = readConversationV3Diagnostics;
