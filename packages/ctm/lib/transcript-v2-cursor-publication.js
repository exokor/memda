'use strict';

function publishTranscriptIngestCursorV2(db, { ctmSessionId, agentSessionId, result, coreDb }) {
  try {
    const registry = require('./row-cursor-registry');
    const ownerId = String(ctmSessionId || '').trim();
    const sourceId = String(agentSessionId || '').trim();
    if (!ownerId || !sourceId) return;

    const publishedAt = Date.now();
    const currentOwner = registry.get(ownerId);
    const delta = result?.rowCursorDelta || {};
    const projectionEpoch = Math.max(
      0,
      Number(currentOwner?.projectionEpoch || 0),
      Number(db.prepare(`
        SELECT generation
          FROM conversation_session_generation_v2
         WHERE session_id=?
      `).get(ownerId)?.generation || 0),
    );
    const ownerPatch = {
      ctmSessionId: ownerId,
      projectionEpoch,
      projectionState: 'ready',
      publishedAt,
      publicationKind: 'ingest',
    };
    const insertedRows = Math.max(0, Number(delta.insertedRows || 0));
    if (insertedRows > 0 && (currentOwner || delta.coldSource === true)) {
      const priorRowCount = Math.max(0, Number(currentOwner?.rowCount || 0));
      const rowCount = priorRowCount + insertedRows;
      ownerPatch.rowCount = rowCount;
      ownerPatch.semanticRowCount = Math.max(
        0,
        Number(currentOwner?.semanticRowCount || 0) + Number(delta.insertedSemanticRows || 0),
      );
      ownerPatch.maxRowId = Math.max(
        Number(currentOwner?.maxRowId || 0),
        Number(delta.maxInsertedRowId || 0),
      );
      ownerPatch.maxMessageIndex = rowCount - 1;
      ownerPatch.dense = true;
      ownerPatch.userPromptCount = Math.max(
        0,
        Number(currentOwner?.userPromptCount || 0) + Number(delta.insertedUserRows || 0),
      );
      if (Number(delta.insertedUserRows || 0) > 0) {
        let maxUserMessageIndex = Number(currentOwner?.maxUserMessageIndex ?? -1);
        if (delta.byteBackfill === true && maxUserMessageIndex >= 0) {
          maxUserMessageIndex += insertedRows;
        }
        if (delta.allItemsInserted === true && Number(delta.lastInsertedUserOrdinal) >= 0) {
          const insertedUserIndex = delta.byteBackfill === true
            ? Number(delta.lastInsertedUserOrdinal)
            : priorRowCount + Number(delta.lastInsertedUserOrdinal);
          maxUserMessageIndex = Math.max(maxUserMessageIndex, insertedUserIndex);
        }
        ownerPatch.maxUserMessageIndex = maxUserMessageIndex;
        ownerPatch.userPromptVersion = Math.max(
          Number(currentOwner?.userPromptVersion || 0),
          Number(delta.maxInsertedRowId || 0),
        );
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
      pendingEvents: (coverage.lastError || (maxEventId > 0 && coveredEventId === 0)) ? 1 : 0,
      cursorLagEvents: Math.max(0, maxEventId - Math.min(maxEventId, coveredEventId)),
      rowBackfillLastError: String(coverage.lastError || ''),
      maxTranscriptEventId: maxEventId,
      rowBackfillCursorEventId: coveredEventId,
      seededBackfillCursors: 0,
    };
    ownerPatch.oraclePublishedAt = publishedAt;

    const truth = registry.computeSourceCursorTruth(db, sourceId, { coreDb, ownerId });
    if (truth?.available === false) return;
    const sourcePatch = {
      ctmSessionId: ownerId,
      jsonlSize: truth.jsonlSize,
      jsonlMtimeMs: truth.jsonlMtimeMs,
      cursorOffset: truth.cursorOffset,
      backfillLagBytes: truth.backfillLagBytes,
      parserVersion: truth.parserVersion,
      maxByteEnd: truth.maxByteEnd,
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


module.exports = { publishTranscriptIngestCursorV2 };
