'use strict';

function hasSessionMessageRows(db) {
  try {
    return !!db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_message_rows'",
    ).get();
  } catch {
    return false;
  }
}

function publishLegacyTranscriptIngestCursor(db, { ctmSessionId, agentSessionId, result, coreDb }) {
  if (!hasSessionMessageRows(db)) return;
  try {
    const registry = require('./row-cursor-registry');
    const ownerId = String(ctmSessionId || '').trim();
    const sourceId = String(agentSessionId || '').trim();
    if (!ownerId || !sourceId) return;

    const publishedAt = Date.now();
    const currentOwner = registry.get(ownerId);
    const delta = result?.rowCursorDelta || null;
    const ownerPatch = { ctmSessionId: ownerId, publishedAt };
    try {
      ownerPatch.projectionEpoch = Math.max(0, Number(db.prepare(`
        SELECT projection_epoch AS projectionEpoch
          FROM conversation_projection_state
         WHERE ctm_session_id = ?
      `).get(ownerId)?.projectionEpoch || 0));
    } catch {
      ownerPatch.projectionEpoch = Math.max(0, Number(currentOwner?.projectionEpoch || 0));
    }
    if (delta && Number(delta.insertedRows || 0) > 0) {
      const insertedRows = Math.max(0, Number(delta.insertedRows || 0));
      const priorCount = Math.max(0, Number(currentOwner?.rowCount || 0));
      const priorMaxIndex = Number(currentOwner?.maxMessageIndex ?? -1);
      const baseMessageIndex = Math.max(0, Number(delta.baseMessageIndex || 0));
      const hasExactBase = !!currentOwner || baseMessageIndex === 0;
      const contiguousAppend = baseMessageIndex === priorMaxIndex + 1
        && Number(delta.maxInsertedMessageIndex || -1) === baseMessageIndex + insertedRows - 1;
      if (hasExactBase) {
        ownerPatch.rowCount = priorCount + insertedRows;
        ownerPatch.semanticRowCount = Math.max(
          0,
          Number(currentOwner?.semanticRowCount || 0) + Number(delta.insertedSemanticRows || 0),
        );
        ownerPatch.maxRowId = Math.max(
          Number(currentOwner?.maxRowId || 0),
          Number(delta.maxInsertedRowId || 0),
        );
        ownerPatch.maxMessageIndex = Math.max(
          priorMaxIndex,
          Number(delta.maxInsertedMessageIndex || -1),
        );
        ownerPatch.maxByteEnd = Math.max(
          Number(currentOwner?.maxByteEnd || 0),
          Number(delta.maxInsertedByteEnd || 0),
        );
        ownerPatch.rowMaxTimestamp = [
          String(currentOwner?.rowMaxTimestamp || ''),
          String(delta.maxInsertedTimestamp || ''),
        ].sort().at(-1) || '';
        ownerPatch.dense = priorCount === 0
          ? contiguousAppend
          : currentOwner?.dense === true && contiguousAppend;
        ownerPatch.userPromptCount = Math.max(
          0,
          Number(currentOwner?.userPromptCount || 0) + Number(delta.insertedUserRows || 0),
        );
        ownerPatch.maxUserMessageIndex = Math.max(
          Number(currentOwner?.maxUserMessageIndex ?? -1),
          Number(delta.maxInsertedUserMessageIndex || -1),
        );
        ownerPatch.userPromptVersion = Number(delta.insertedUserRows || 0) > 0
          ? Math.max(
            Number(currentOwner?.userPromptVersion || 0) + 1,
            Number(delta.maxInsertedRowId || 0),
          )
          : Number(currentOwner?.userPromptVersion || 0);
      }
    }

    const maxEventId = Math.max(0, Number(db.prepare(`
      SELECT id
        FROM transcript_events INDEXED BY idx_transcript_events_ctm_id
       WHERE ctm_session_id = ?
       ORDER BY id DESC
       LIMIT 1
    `).get(ownerId)?.id || 0));
    const coverage = db.prepare(`
      SELECT max_event_id AS maxEventId, last_error AS lastError
        FROM transcript_row_backfill_cursors
       WHERE ctm_session_id = ?
    `).get(ownerId) || {};
    const coveredEventId = Math.max(0, Number(coverage.maxEventId || 0));
    ownerPatch.oracleState = {
      // Coverage lag between sampled audits is diagnostic, not import debt. A
      // sampled gap records last_error; a zero cursor still identifies legacy
      // rows that have never completed an initial proof.
      pendingEvents: (coverage.lastError || (maxEventId > 0 && coveredEventId === 0)) ? 1 : 0,
      cursorLagEvents: Math.max(0, maxEventId - Math.min(maxEventId, coveredEventId)),
      rowBackfillLastError: String(coverage.lastError || ''),
      maxTranscriptEventId: maxEventId,
      rowBackfillCursorEventId: coveredEventId,
      seededBackfillCursors: 0,
    };
    ownerPatch.oraclePublishedAt = publishedAt;
    ownerPatch.publicationKind = 'ingest';

    // Share the exact byte-truth computation (conditional agent_sessions.file_size
    // floor + superseded-row exclusion) the boot seed uses, so a real ingest and the seed
    // it may be correcting can never disagree.
    const truth = registry.computeSourceCursorTruth(db, sourceId, { coreDb, ownerId }); if (truth?.available === false) return;
    const sourcePatch = {
      ctmSessionId: ownerId,
      jsonlSize: truth.jsonlSize,
      jsonlMtimeMs: truth.jsonlMtimeMs,
      cursorOffset: truth.cursorOffset,
      backfillLagBytes: truth.backfillLagBytes,
      parserVersion: truth.parserVersion,
      maxByteEnd: Math.max(0, Number(db.prepare(`
        SELECT MAX(byte_end) AS maxByteEnd
          FROM session_message_rows INDEXED BY idx_session_message_rows_ctm_source_id
         WHERE ctm_session_id = ? AND source_id = ?
      `).get(ownerId, sourceId)?.maxByteEnd || 0)),
      publishedAt,
      publicationKind: 'ingest',
    };

    if (sourceId === ownerId) registry.publish(ownerId, { ...ownerPatch, ...sourcePatch });
    else {
      registry.publish(ownerId, ownerPatch);
      registry.publish(sourceId, sourcePatch);
    }
  } catch (error) {
    console.warn(`[transcript-store] incremental cursor publication failed: ${error.message}`);
  }
}


module.exports = { publishLegacyTranscriptIngestCursor };
