'use strict';
const S = require('../state');
const functions1 = require('./01-functions');



function commitConversationDelta(db, delta, options = {}) {
  if (!db) throw new Error('db is required');
  S.ensureConversationKernelTables(db);
  functions1._validate(delta);
  S.assertConversationIngestionEnabled(db, delta);
  S.enrollConversationSource(db, delta);
  functions1.seedConversationOrderKeyMigrationDebt(db, {
    ctmSessionId: delta.canonicalSessionId,
    enabled: options.orderKeyMigrationEnabled,
  });

  const transaction = db.transaction(() => {
    const source = S.getConversationSource(db, delta.sourceId);
    if (!source
        || source.provider !== String(delta.provider).toLowerCase()
        || source.adapterKind !== delta.adapterKind
        || source.canonicalSessionId !== delta.canonicalSessionId) {
      throw Object.assign(new Error('conversation source ownership changed'), { code: 'CTM_CONVERSATION_OWNER_STALE' });
    }
    if (source.sourceVersion !== Number(delta.baseSourceVersion)) {
      throw Object.assign(new Error('conversation source version is stale'), { code: 'CTM_CONVERSATION_SOURCE_STALE' });
    }
    if (source.generation !== Number(delta.generation)) {
      throw Object.assign(new Error('conversation source generation is stale'), { code: 'CTM_CONVERSATION_GENERATION_STALE' });
    }
    const contentState = db.prepare(`
      SELECT content_generation AS contentGeneration, purge_fenced AS purgeFenced
        FROM conversation_content_generations WHERE ctm_session_id=?
    `).get(source.canonicalSessionId) || { contentGeneration: 1, purgeFenced: 0 };
    const currentContentGeneration = Math.max(1, Number(contentState.contentGeneration || 1));
    const incomingContentGeneration = delta.contentGeneration == null
      ? source.contentGeneration
      : Number(delta.contentGeneration);
    if (Number(contentState.purgeFenced || 0) === 1) {
      throw Object.assign(new Error('conversation is fenced for prompt purge'), {
        code: 'CTM_CONVERSATION_PURGE_FENCED',
      });
    }
    if (source.contentGeneration !== currentContentGeneration
        || incomingContentGeneration !== currentContentGeneration) {
      throw Object.assign(new Error('conversation content generation is stale'), {
        code: 'CTM_CONVERSATION_CONTENT_GENERATION_STALE',
      });
    }
    if (source.parserVersion && delta.parserVersion != null
        && Number(delta.parserVersion) < source.parserVersion) {
      throw Object.assign(new Error('conversation parser version is stale'), { code: 'CTM_CONVERSATION_PARSER_STALE' });
    }

    const sessionId = source.canonicalSessionId;
    const generation = source.generation;
    const priorProjection = db.prepare(`
      SELECT projection_epoch, ordering_epoch, latest_row_hwm, semantic_count, last_user_timestamp,
             reindex_low_water, order_key_state
        FROM conversation_projection_state WHERE ctm_session_id=?
    `).get(sessionId);
    const priorOutbox = db.prepare(`
      SELECT latest_message_index, latest_timestamp
        FROM conversation_update_outbox WHERE ctm_session_id=?
    `).get(sessionId);
    const existingManifest = db.prepare(`
      SELECT * FROM conversation_source_manifest
       WHERE source_id = ? AND generation = ? AND source_event_key = ?
    `);
    const semanticInLineage = db.prepare(`
      SELECT m.row_uuid, m.source_id, m.generation, m.source_event_key,
             m.projection_authority
        FROM conversation_source_manifest m
        JOIN conversation_sources s ON s.source_id = m.source_id
       WHERE s.lineage_group = ? AND s.canonical_session_id = ?
         AND m.semantic_message_key = ? AND m.tombstone = 0 AND m.row_uuid != ''
       ORDER BY m.updated_at DESC LIMIT 1
    `);
    const rowByUuid = db.prepare(`SELECT id, message_index, role, text, timestamp, meta,
      source_id, source_generation, source_event_key, semantic_message_key, order_key,
      source_path, source_provider, source_seq, byte_start, byte_end, parent_uuid,
      parser_version, message_uuid, event_hash, content_overflow
      FROM session_message_rows
      WHERE ctm_session_id = ? AND message_uuid = ? AND message_uuid != ''`);
    const rowBySourceEvent = db.prepare(`SELECT id, message_index, role, text, timestamp, meta,
      source_id, source_generation, source_event_key, semantic_message_key, order_key,
      source_path, source_provider, source_seq, byte_start, byte_end, parent_uuid,
      parser_version, message_uuid, event_hash, content_overflow
      FROM session_message_rows
      WHERE ctm_session_id = ? AND source_id = ? AND source_generation = ? AND source_event_key = ?
        AND source_id != '' AND source_event_key != ''
      LIMIT 1`);
    // Ignore the negative staging region when picking the next index. Rows parked at
    // negative message_index are either mid-flight (legacy staged/apply fallback path) or
    // leftover from a pre-fix livelock — MAX(message_index) over the
    // WHOLE session would be
    // depressed by them, handing fresh rows low positive indices that a later reindex/apply pass
    // reclaims and collides with (the exact UNIQUE-constraint livelock). Only real, already-final
    // (non-negative) indices are eligible next-index candidates.
    const legacyBackfillIdentity = new Map();
    const legacyBackfillConsumed = new Set();
    if (delta.reason === 'byte-gap-backfill' && Number(delta.parserVersion || 0) >= 3) {
      const ranges = new Map();
      for (const mutation of delta.mutations) {
        if (mutation.op === 'delete') continue;
        const position = mutation.sourcePosition || {};
        const locator = String(position.locator || '').trim();
        const byteStart = Math.max(0, Number(position.byteStart || 0));
        const byteEnd = Math.max(byteStart, Number(position.byteEnd || 0));
        if (!locator || byteEnd <= byteStart) continue;
        const priorRange = ranges.get(locator);
        ranges.set(locator, priorRange
          ? { min: Math.min(priorRange.min, byteStart), max: Math.max(priorRange.max, byteEnd) }
          : { min: byteStart, max: byteEnd });
      }
      const selectLegacy = db.prepare(`SELECT id, message_index, role, text, timestamp, meta,
        source_id, source_generation, source_event_key, semantic_message_key, order_key,
        source_path, source_provider, source_seq, byte_start, byte_end, parent_uuid,
        parser_version, message_uuid, event_hash, content_overflow
        FROM session_message_rows
        WHERE ctm_session_id=? AND parser_version < 3 AND source_path=?
          AND byte_end>? AND byte_start<?
        ORDER BY byte_start, id LIMIT 2000`);
      for (const [locator, range] of ranges) {
        for (const row of selectLegacy.all(sessionId, locator, range.min, range.max)) {
          const key = functions1._legacyBackfillIdentityKey(row.role, row.timestamp, row.text);
          const matches = legacyBackfillIdentity.get(key) || [];
          if (matches.length < 2) matches.push(row);
          legacyBackfillIdentity.set(key, matches);
        }
      }
    }
    const openReindexDebt = db.prepare(`SELECT phase FROM conversation_reindex_debt
      WHERE ctm_session_id=?`).get(sessionId);
    const preservesOpenPlan = !!openReindexDebt
      && ['plan', 'stage', 'apply'].includes(openReindexDebt.phase);
    let appendTimestampBoundary = preservesOpenPlan && priorOutbox
      ? String(priorOutbox.latest_timestamp || '')
      : '';
    let tailAppendSafe = preservesOpenPlan && !!priorOutbox;
    let nextMessageIndex = functions1._nextAppendIndex(db, sessionId);
    // The watermark this commit is allowed to TRUST for a bounded reindex load. Fetching
    // the boundary row's timestamp once, up front, keeps the per-insert out-of-order check below
    // O(1) instead of a query per mutation. priorLowWater/watermarkInsertSafe are read-only inputs
    // to the boundedLoadSafe decision made after the loop — see there for the full invalidation
    // rule (any delete/reposition, or an insert landing at/before this boundary, invalidates it).
    const priorLowWater = functions1._reindexBoundedLoadEnabled()
      ? Math.max(0, Number(priorProjection?.reindex_low_water || 0)) : 0;
    const watermarkBoundaryRow = priorLowWater > 0
      ? db.prepare(`SELECT timestamp FROM session_message_rows
          WHERE ctm_session_id=? AND message_index=?`).get(sessionId, priorLowWater - 1)
      : null;
    let watermarkInsertSafe = priorLowWater > 0 && !!watermarkBoundaryRow;
    const watermarkBoundaryTimestamp = String(watermarkBoundaryRow?.timestamp || '');
    // Make the insert idempotent on (ctm_session_id, message_uuid) — the partial unique
    // index at db.js idx_session_message_rows_message_uuid — so a duplicate/retried row can never
    // throw and poison this transaction; DO NOTHING keeps whatever committed first (rowUuid is
    // always non-empty by the time insertRow.run() is called below, so the partial index's WHERE
    // always matches). This is belt-and-suspenders: the existingRow lookup above (rowByUuid /
    // rowBySourceEvent / legacy-backfill) already finds same-uuid rows in the normal case and
    // routes them to updateRow instead — this only fires if that lookup somehow missed one.
    // Flag OFF reproduces the original throwing INSERT exactly (byte-identical to the original).
    const insertRow = db.prepare(functions1._cursorDecoupleEnabled() ? `
      INSERT INTO session_message_rows
        (ctm_session_id, message_index, role, text, timestamp, meta,
         source_id, source_path, source_provider, source_seq, byte_start, byte_end,
         event_hash, message_uuid, parent_uuid, parser_version,
         source_generation, source_event_key, semantic_message_key, order_key, content_overflow, kind)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ctm_session_id, message_uuid) WHERE message_uuid IS NOT NULL AND message_uuid != ''
      DO NOTHING
    ` : `
      INSERT INTO session_message_rows
        (ctm_session_id, message_index, role, text, timestamp, meta,
         source_id, source_path, source_provider, source_seq, byte_start, byte_end,
         event_hash, message_uuid, parent_uuid, parser_version,
         source_generation, source_event_key, semantic_message_key, order_key, content_overflow, kind)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const updateRow = db.prepare(`
      UPDATE session_message_rows
         SET role=?, text=?, timestamp=?, meta=?, content_overflow=?, parent_uuid=?, parser_version=?, message_uuid=?,
             event_hash=?, semantic_message_key=?, order_key=?, source_path=?, source_provider=?,
             source_seq=?, byte_start=?, byte_end=?, source_id=?, source_generation=?, source_event_key=?, kind=?
       WHERE id=?
    `);
    const upsertManifest = db.prepare(`
      INSERT INTO conversation_source_manifest
        (source_id, generation, source_event_key, semantic_message_key, row_uuid,
         content_hash, provider_order_key, projection_authority,
         last_seen_generation, tombstone, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, datetime('now'))
      ON CONFLICT(source_id, generation, source_event_key) DO UPDATE SET
        semantic_message_key=CASE WHEN excluded.projection_authority >= conversation_source_manifest.projection_authority
          THEN excluded.semantic_message_key ELSE conversation_source_manifest.semantic_message_key END,
        row_uuid=CASE WHEN excluded.projection_authority >= conversation_source_manifest.projection_authority
          THEN excluded.row_uuid ELSE conversation_source_manifest.row_uuid END,
        content_hash=CASE WHEN excluded.projection_authority >= conversation_source_manifest.projection_authority
          THEN excluded.content_hash ELSE conversation_source_manifest.content_hash END,
        provider_order_key=CASE WHEN excluded.projection_authority >= conversation_source_manifest.projection_authority
          THEN excluded.provider_order_key ELSE conversation_source_manifest.provider_order_key END,
        projection_authority=MAX(conversation_source_manifest.projection_authority, excluded.projection_authority),
        last_seen_generation=excluded.last_seen_generation,
        tombstone=CASE WHEN excluded.projection_authority >= conversation_source_manifest.projection_authority
          THEN 0 ELSE conversation_source_manifest.tombstone END,
        updated_at=datetime('now')
    `);
    const tombstoneManifest = db.prepare(`
      UPDATE conversation_source_manifest SET tombstone=1, updated_at=datetime('now')
       WHERE source_id=? AND generation=? AND source_event_key=? AND tombstone=0
    `);
    const activeRowReferences = db.prepare('SELECT COUNT(*) AS n FROM conversation_source_manifest WHERE row_uuid = ? AND tombstone = 0');
    const deleteRow = db.prepare('DELETE FROM session_message_rows WHERE ctm_session_id = ? AND message_uuid = ?');
    const upsertStagingRow = db.prepare(`
      INSERT INTO conversation_projection_staging
        (source_id, generation, source_event_key, ctm_session_id,
         semantic_message_key, row_uuid, role, text, timestamp, meta,
         source_path, source_provider, source_seq, byte_start, byte_end,
        event_hash, parent_uuid, parser_version, order_key, content_overflow, content_hash,
         kind, projection_authority)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id, generation, source_event_key) DO UPDATE SET
        semantic_message_key=excluded.semantic_message_key,
        row_uuid=excluded.row_uuid,
        role=excluded.role,
        text=excluded.text,
        timestamp=excluded.timestamp,
        meta=excluded.meta,
        source_path=excluded.source_path,
        source_provider=excluded.source_provider,
        source_seq=excluded.source_seq,
        byte_start=excluded.byte_start,
        byte_end=excluded.byte_end,
        event_hash=excluded.event_hash,
        parent_uuid=excluded.parent_uuid,
        parser_version=excluded.parser_version,
        order_key=excluded.order_key,
        content_overflow=excluded.content_overflow,
        kind=excluded.kind,
        content_hash=excluded.content_hash,
        projection_authority=MAX(conversation_projection_staging.projection_authority, excluded.projection_authority)
    `);
    const deleteStagingRow = db.prepare(`DELETE FROM conversation_projection_staging
      WHERE source_id=? AND generation=? AND source_event_key=?`);

    let rowsInserted = 0;
    let rowsUpdated = 0;
    let rowsDeleted = 0;
    let rowsStaged = 0;
    let rowsPromoted = 0;
    let rowsRepositioned = 0;
    let rowsReindexed = 0;
    let legacyRowsReconciled = 0;
    let reindexDeferred = false;
    const reindexMetrics = { rowsScanned: 0, rowsWritten: 0, updateStatements: 0 };
    let authorityDowngradesBlocked = 0;
    let latestInsertedRowHwm = 0;
    let latestInsertedMessageIndex = -1;
    let latestInsertedTimestamp = '';
    let latestInsertedUserTimestamp = '';
    const seenKeys = new Set((delta.snapshotEventKeys || []).map(String));
    for (let i = 0; i < delta.mutations.length; i += 1) {
      const mutation = delta.mutations[i];
      const eventKey = String(mutation.sourceEventKey);
      seenKeys.add(eventKey);
      if (delta.rebuildProjection === true) {
        if (mutation.op === 'delete') {
          deleteStagingRow.run(delta.sourceId, generation, eventKey);
          continue;
        }
        const semanticKey = String(mutation.semanticMessageKey || eventKey);
        const contentHash = functions1._contentHash(mutation);
        const boundedMutation = S.boundRecoverableMutation(mutation, S.MAX_INLINE_ROW_BYTES);
        const storedMutation = boundedMutation.mutation;
        const position = mutation.sourcePosition || {};
        const rowUuid = functions1._stableRowUuid({ ...delta, lineageGroup: source.lineageGroup }, mutation);
        const contentOverflow = boundedMutation.overflow || storedMutation.structuredMeta?.ctmOverflow ? 1 : 0;
        upsertStagingRow.run(
          delta.sourceId,
          generation,
          eventKey,
          sessionId,
          semanticKey,
          rowUuid,
          String(storedMutation.role),
          String(storedMutation.text),
          String(storedMutation.timestamp || ''),
          functions1._rowMeta(storedMutation),
          String(position.locator || ''),
          String(delta.provider),
          Number(position.sequence ?? i),
          Number(position.byteStart || 0),
          Number(position.byteEnd || 0),
          String(mutation.eventHash || contentHash),
          String(mutation.parentUuid || ''),
          Number(delta.parserVersion || 0),
          functions1._orderKey(mutation, i),
          contentOverflow,
          contentHash,
          functions1.classifyConversationRowKind(storedMutation),
          functions1._projectionAuthority(mutation.projectionAuthority),
        );
        rowsStaged += 1;
        continue;
      }
      const prior = existingManifest.get(delta.sourceId, generation, eventKey);
      if (mutation.op === 'delete') {
        if (delta.deletionProof !== 'complete-snapshot' && delta.correctionProof !== 'provider-fold') {
          throw Object.assign(new Error('delete requires complete-snapshot or provider-fold proof'), { code: 'CTM_CONVERSATION_DELETE_UNPROVEN' });
        }
        if (prior && !prior.tombstone) {
          tombstoneManifest.run(delta.sourceId, generation, eventKey);
          if (prior.row_uuid && activeRowReferences.get(prior.row_uuid).n === 0) {
            rowsDeleted += Number(deleteRow.run(sessionId, prior.row_uuid).changes || 0);
          }
        }
        continue;
      }

      const semanticKey = String(mutation.semanticMessageKey || eventKey);
      const contentHash = functions1._contentHash(mutation);
      const boundedMutation = S.boundRecoverableMutation(mutation, S.MAX_INLINE_ROW_BYTES);
      const storedMutation = boundedMutation.mutation;
      const orderKey = functions1._orderKey(mutation, i);
      const incomingAuthority = functions1._projectionAuthority(mutation.projectionAuthority);
      const storedAuthority = prior == null
        ? incomingAuthority
        : functions1._projectionAuthority(prior.projection_authority);
      const isPromotion = prior != null && incomingAuthority > storedAuthority;
      const isDowngrade = prior != null && incomingAuthority < storedAuthority;
      let rowUuid = prior?.row_uuid || '';
      let reusedSemanticRow = false;
      let legacyLiveSubmitAdoption = false;
      let legacyLiveSubmitEventKey = '';
      let existingRow = rowUuid ? rowByUuid.get(sessionId, rowUuid) : null;
      // The source-event uniqueness constraint is the durable ownership fact.
      // A legacy projector or interrupted migration can rewrite message_uuid
      // while leaving both that source identity and the manifest intact. Adopt
      // the owned row before attempting an insert, then repair the manifest in
      // the normal upsert below.
      if (!existingRow) {
        const sourceEventRow = rowBySourceEvent.get(sessionId, delta.sourceId, generation, eventKey);
        if (sourceEventRow) {
          rowUuid = String(sourceEventRow.message_uuid || '');
          existingRow = sourceEventRow;
        }
      }
      if (!existingRow && delta.reason === 'byte-gap-backfill' && Number(delta.parserVersion || 0) >= 3) {
        const legacyMatches = legacyBackfillIdentity.get(functions1._legacyBackfillIdentityKey(
          storedMutation.role, storedMutation.timestamp, storedMutation.text,
        )) || [];
        // An exact role/timestamp/text identity is the hash-drift fallback for v1/v2.
        // Refuse ambiguous matches; inserting is safer than electing the wrong survivor.
        if (legacyMatches.length === 1 && !legacyBackfillConsumed.has(legacyMatches[0].id)) {
          existingRow = legacyMatches[0];
          legacyBackfillConsumed.add(existingRow.id);
          rowUuid = String(existingRow.message_uuid || rowUuid || '');
          legacyRowsReconciled += 1;
        }
      }
      if (!rowUuid && source.lineageGroup && semanticKey) {
        const semanticMatch = semanticInLineage.get(source.lineageGroup, sessionId, semanticKey);
        rowUuid = semanticMatch?.row_uuid || '';
        // A second physical event for the same semantic message is provenance only. Mutable
        // provider records use a stable sourceEventKey and therefore update through `prior`;
        // a different event key must not replace the chosen survivor (for example Codex's
        // task_complete followed by a duplicate response_item final).
        const incomingProviderId = eventKey.match(/^ctm-jsonl:provider:(.+)$/)?.[1] || '';
        const legacyProviderId = String(semanticMatch?.source_event_key || '')
          .match(/^live-submit:provider:(.+)$/)?.[1] || '';
        legacyLiveSubmitAdoption = !!rowUuid
          && semanticMatch?.source_id === delta.sourceId
          && Number(semanticMatch?.generation || 0) === generation
          && incomingProviderId !== ''
          && incomingProviderId === legacyProviderId
          && incomingAuthority > functions1._projectionAuthority(semanticMatch?.projection_authority);
        if (legacyLiveSubmitAdoption) legacyLiveSubmitEventKey = String(semanticMatch.source_event_key);
        reusedSemanticRow = !!rowUuid && !legacyLiveSubmitAdoption;
      }
      if (!rowUuid) rowUuid = functions1._stableRowUuid({ ...delta, lineageGroup: source.lineageGroup }, mutation);
      if (!existingRow) existingRow = rowByUuid.get(sessionId, rowUuid);
      const meta = functions1._rowMeta(storedMutation);
      const contentOverflow = boundedMutation.overflow || storedMutation.structuredMeta?.ctmOverflow ? 1 : 0;
      const position = mutation.sourcePosition || {};
      if (!existingRow) {
        const nextIndex = nextMessageIndex;
        nextMessageIndex += 1;
        const insertedRow = insertRow.run(
          sessionId, nextIndex, String(storedMutation.role), String(storedMutation.text), String(storedMutation.timestamp || ''), meta,
          delta.sourceId, String(position.locator || ''), String(delta.provider), Number(position.sequence || i),
          Number(position.byteStart || 0), Number(position.byteEnd || 0), String(mutation.eventHash || contentHash), rowUuid,
          String(mutation.parentUuid || ''), Number(delta.parserVersion || 0), generation, eventKey, semanticKey, orderKey,
          contentOverflow,
          functions1.classifyConversationRowKind(storedMutation),
        );
        // With the idempotent ON CONFLICT ... DO NOTHING variant (cursor-decouple on), a
        // duplicate message_uuid the earlier existingRow lookup somehow missed lands here with
        // changes===0 — nothing was actually inserted, so none of this commit's bookkeeping
        // (rowsInserted, hwm/index/timestamp tracking, watermark safety) should treat it as a
        // new row. nextMessageIndex was still advanced past nextIndex above, deliberately, so a
        // later genuinely-new mutation in this same batch can't collide with the skipped index.
        if (Number(insertedRow.changes || 0) > 0) {
          rowsInserted += 1;
          if (preservesOpenPlan) {
            const appendedTimestamp = String(storedMutation.timestamp || '');
            if (!tailAppendSafe || !appendTimestampBoundary
                || !appendedTimestamp || appendedTimestamp <= appendTimestampBoundary) {
              tailAppendSafe = false;
            } else {
              appendTimestampBoundary = appendedTimestamp;
            }
          }
          // This insert is only "watermark-safe" if it lands strictly after the watermark's
          // own boundary timestamp — an out-of-order insert (e.g. a byte-gap-backfill landing
          // chronologically BEFORE the proven-dense prefix) can only be resolved by re-examining
          // rows at/below the watermark too, which a bounded (>= watermark) load can never see.
          if (watermarkInsertSafe) {
            const insertedTimestamp = String(storedMutation.timestamp || '');
            if (!insertedTimestamp || insertedTimestamp <= watermarkBoundaryTimestamp) {
              watermarkInsertSafe = false;
            }
          }
          latestInsertedRowHwm = Math.max(latestInsertedRowHwm, Number(insertedRow.lastInsertRowid || 0));
          latestInsertedMessageIndex = Math.max(latestInsertedMessageIndex, nextIndex);
          latestInsertedTimestamp = String(storedMutation.timestamp || '') > latestInsertedTimestamp
            ? String(storedMutation.timestamp || '') : latestInsertedTimestamp;
          if (String(storedMutation.role) === 'user') {
            latestInsertedUserTimestamp = String(storedMutation.timestamp || '') > latestInsertedUserTimestamp
              ? String(storedMutation.timestamp || '') : latestInsertedUserTimestamp;
          }
        }
      } else {
        const electedFieldsDrifted = (
          String(existingRow.source_id || '') !== String(delta.sourceId)
          || Number(existingRow.source_generation || 0) !== generation
          || String(existingRow.source_event_key || '') !== eventKey
          || String(existingRow.semantic_message_key || '') !== semanticKey
          || String(existingRow.order_key || '') !== orderKey
          || Number(existingRow.source_seq || 0) !== Number(position.sequence ?? i)
          || String(existingRow.source_path || '') !== String(position.locator || '')
          || Number(existingRow.byte_start || 0) !== Number(position.byteStart || 0)
          || Number(existingRow.byte_end || 0) !== Number(position.byteEnd || 0)
        );
        const contentChanged = !prior || prior.content_hash !== contentHash;
        const positionChanged = !prior || prior.provider_order_key !== orderKey;
        const shouldMaterializeUpdate = !reusedSemanticRow && !isDowngrade
          && (isPromotion || contentChanged || positionChanged || electedFieldsDrifted);
        if (isDowngrade) authorityDowngradesBlocked += 1;
        if (isPromotion || legacyLiveSubmitAdoption) rowsPromoted += 1;
        if (shouldMaterializeUpdate && (positionChanged || String(existingRow.order_key || '') !== orderKey)) {
          rowsRepositioned += 1;
        }
        if (shouldMaterializeUpdate) {
          updateRow.run(
            String(storedMutation.role), String(storedMutation.text), String(storedMutation.timestamp || ''), meta, contentOverflow,
            String(mutation.parentUuid || ''), Number(delta.parserVersion || 0), rowUuid,
            String(mutation.eventHash || contentHash), semanticKey, orderKey,
            String(position.locator || ''), String(delta.provider), Number(position.sequence ?? i),
            Number(position.byteStart || 0), Number(position.byteEnd || 0),
            delta.sourceId, generation, eventKey,
            functions1.classifyConversationRowKind(storedMutation),
            existingRow.id,
          );
          rowsUpdated += 1;
        }
      }
      upsertManifest.run(
        delta.sourceId,
        generation,
        eventKey,
        semanticKey,
        rowUuid,
        contentHash,
        orderKey,
        incomingAuthority,
        generation,
      );
      if (legacyLiveSubmitEventKey) {
        tombstoneManifest.run(delta.sourceId, generation, legacyLiveSubmitEventKey);
      }
    }

    if (delta.snapshotComplete && delta.deletionProof === 'complete-snapshot') {
      const active = db.prepare(`
        SELECT source_event_key, row_uuid FROM conversation_source_manifest
         WHERE source_id=? AND generation=? AND tombstone=0
      `).all(delta.sourceId, generation);
      for (const item of active) {
        if (seenKeys.has(item.source_event_key)) continue;
        tombstoneManifest.run(delta.sourceId, generation, item.source_event_key);
        if (item.row_uuid && activeRowReferences.get(item.row_uuid).n === 0) {
          rowsDeleted += Number(deleteRow.run(sessionId, item.row_uuid).changes || 0);
        }
      }
      if (delta.replaceUnownedProjection) {
        const activeSources = Number(db.prepare(`
          SELECT COUNT(*) AS n FROM conversation_sources
           WHERE canonical_session_id=? AND state='active'
        `).get(sessionId)?.n || 0);
        if (activeSources === 1) {
          rowsDeleted += Number(db.prepare(`
            DELETE FROM session_message_rows
             WHERE ctm_session_id=? AND (source_id IS NULL OR source_id='')
          `).run(sessionId).changes || 0);
        }
      }
    }
    // A bounded reindex load may only trust the prior watermark if NOTHING this commit
    // could have disturbed rows at/below it — any delete, any reposition of an existing row, or
    // an out-of-order insert against the watermark boundary (tracked in the loop above via
    // watermarkInsertSafe). Any of those invalidates the watermark outright (reset to 0) rather
    // than merely "not advance" it, since a future bounded load must not silently trust a prefix
    // that might no longer be correctly ordered. reindexLowWater starts at the (possibly just
    // invalidated) value and is only updated again below if _maybeReindexDense actually proves a
    // new one (newLowWater) — anything else (deferred to debt, existing debt already open)
    // deliberately leaves it exactly as computed here.
    let reindexLowWater = priorLowWater;
    if (!functions1._reindexBoundedLoadEnabled()) {
      reindexLowWater = 0;
    } else if (rowsDeleted > 0 || rowsRepositioned > 0) {
      reindexLowWater = 0;
    }
    if (rowsInserted > 0 || rowsDeleted > 0 || rowsRepositioned > 0) {
      const boundedLoadSafe = functions1._reindexBoundedLoadEnabled() && priorLowWater > 0
        && rowsDeleted === 0 && rowsRepositioned === 0 && watermarkInsertSafe;
      const reindexOptions = {
        ...options,
        insertedRows: rowsInserted,
        deletedRows: rowsDeleted,
        repositionedRows: rowsRepositioned,
        tailAppendSafe,
        reindexLowWater: boundedLoadSafe ? priorLowWater : 0,
      };
      if (functions1._cursorDecoupleEnabled()) {
        // Hardening: _reindexDense's two-pass rewrite (offset pass -> final pass, see its
        // own header comment) can throw BETWEEN the two passes — the offset pass's negative
        // message_index writes would then already be applied. Without a savepoint here, a catch
        // that simply swallows the error and lets the outer transaction commit would durably
        // persist those negative-parked rows: _recordReindexFailure quarantines the session after
        // _quarantineThreshold (default 5) consecutive failures, which stops the drain from ever
        // selecting it again — a deterministically-failing reindex would then leave negative
        // indices committed FOREVER (they sort to the very top of the conversation; persistent,
        // user-visible corruption). A SAVEPOINT scoped to just the reindex attempt fixes this: on
        // failure, ROLLBACK TO undoes ONLY the reindex's partial writes, while everything already
        // committed in THIS transaction before the savepoint (the row inserts) and everything
        // committed AFTER it (the source-version update, member byte_cursor upsert, below) is
        // untouched — nested savepoints inside a better-sqlite3 db.transaction() are standard
        // SQLite and roll back independently of the outer transaction.
        db.exec('SAVEPOINT reindex_sp');
        try {
          const reindex = functions1._maybeReindexDense(db, sessionId, reindexMetrics, reindexOptions);
          db.exec('RELEASE reindex_sp');
          rowsReindexed = reindex.rowsReindexed;
          reindexDeferred = reindex.deferred;
          if (Number.isFinite(reindex.newLowWater)) reindexLowWater = reindex.newLowWater;
        } catch (e) {
          // Undo any partial two-pass write FIRST, before recording anything — the debt/failure
          // bookkeeping below must land on a clean, fully-repaired-or-untouched row set, not on
          // top of parked negative indices.
          db.exec('ROLLBACK TO reindex_sp');
          db.exec('RELEASE reindex_sp');
          // A reindex failure (a UNIQUE(ctm_session_id, message_index) collision inside
          // _reindexDense, a duplicate-uuid throw, etc.) must NEVER roll back the WHOLE
          // transaction — that would discard the row inserts AND, one level up in
          // transcript-store.js's insertChunkTx, the durable byte-cursor advance too, causing the
          // exact same bytes to be re-read forever (the livelock). Record
          // reindex debt + tally the failure counter (both are plain statements inside this still-
          // committing transaction, unlike _drainConversationReindexDebtAtomic's catch, which runs
          // after an actual outer rollback) and keep going: the chunk's rows stay committed
          // (exactly as they were before this reindex attempt — the savepoint guarantees that),
          // the cursor still advances below, and the drain repairs ordering later.
          functions1._recordReindexDebt(db, sessionId, `commit-reindex-failed:${e?.code || 'error'}`);
          functions1._recordReindexFailure(db, sessionId, e, functions1._quarantineThreshold(options));
          reindexDeferred = true;
          // With the savepoint, NO partial reindex write is ever committed — this reset is now
          // conservative bookkeeping (we simply haven't proven a NEW, larger dense prefix this
          // commit), not load-bearing for correctness the way it was before the savepoint existed.
          reindexLowWater = 0;
        }
      } else {
        const reindex = functions1._maybeReindexDense(db, sessionId, reindexMetrics, reindexOptions);
        rowsReindexed = reindex.rowsReindexed;
        reindexDeferred = reindex.deferred;
        if (Number.isFinite(reindex.newLowWater)) reindexLowWater = reindex.newLowWater;
      }
    }
    functions1._inject(options, 'after-rows');

    const sourceVersion = source.sourceVersion + 1;
    db.prepare(`
      UPDATE conversation_sources
         SET source_version=?, parser_version=MAX(parser_version, ?), observed_hwm=?, committed_hwm=?, continuation_json=?,
             state=?, last_error='', updated_at=datetime('now')
       WHERE source_id=? AND source_version=?
    `).run(
      sourceVersion,
      Number(delta.parserVersion || 0),
      JSON.stringify(delta.observedHwm || {}),
      JSON.stringify(delta.committedHwm ?? delta.observedHwm ?? {}),
      delta.continuation ? JSON.stringify(delta.continuation) : '',
      delta.continuationPending === true ? 'catching_up' : 'active',
      delta.sourceId,
      source.sourceVersion,
    );
    for (const member of delta.memberProgress || []) {
      S.upsertConversationSourceMember(db, delta.sourceId, member);
    }
    functions1._inject(options, 'after-source');

    const changed = rowsInserted + rowsUpdated + rowsDeleted > 0;
    const sourceSet = db.prepare(`
      SELECT COALESCE(SUM(source_version), 0) AS version,
             SUM(CASE WHEN state!='active' THEN 1 ELSE 0 END) AS pending
        FROM conversation_sources WHERE canonical_session_id=?
    `).get(sessionId) || {};
    let projectionEpoch = Number(priorProjection?.projection_epoch || 0);
    if (changed) projectionEpoch += 1;
    const orderBoundaryChanged = rowsDeleted > 0 || rowsRepositioned > 0 || rowsReindexed > 0;
    let orderingEpoch = Number(priorProjection?.ordering_epoch || 0);
    if (orderBoundaryChanged) orderingEpoch += 1;
    const requiresProjectionReconcile = !priorProjection || !priorOutbox;
    const rowStats = requiresProjectionReconcile
      ? db.prepare(`
          SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS hwm,
                 COALESCE(MAX(CASE WHEN role='user' THEN timestamp ELSE '' END), '') AS last_user_timestamp,
                 COALESCE(MAX(message_index), -1) AS max_index,
                 COALESCE(MAX(timestamp), '') AS latest_timestamp
            FROM session_message_rows WHERE ctm_session_id=?
        `).get(sessionId)
      : {
        n: Math.max(0, Number(priorProjection.semantic_count || 0) + rowsInserted - rowsDeleted),
        hwm: Math.max(Number(priorProjection.latest_row_hwm || 0), latestInsertedRowHwm),
        last_user_timestamp: String(latestInsertedUserTimestamp || '') > String(priorProjection.last_user_timestamp || '')
          ? latestInsertedUserTimestamp : String(priorProjection.last_user_timestamp || ''),
        max_index: Math.max(Number(priorOutbox.latest_message_index ?? -1), latestInsertedMessageIndex),
        latest_timestamp: String(latestInsertedTimestamp || '') > String(priorOutbox.latest_timestamp || '')
          ? latestInsertedTimestamp : String(priorOutbox.latest_timestamp || ''),
      };
    const orderKeyState = String(priorProjection?.order_key_state || 'complete');
    db.prepare(`
      INSERT INTO conversation_projection_state
        (ctm_session_id, projection_epoch, ordering_epoch, source_set_version, latest_row_hwm,
         semantic_count, last_user_timestamp, state, reindex_low_water, order_key_state,
         last_error, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', datetime('now'))
      ON CONFLICT(ctm_session_id) DO UPDATE SET
        projection_epoch=excluded.projection_epoch,
        ordering_epoch=excluded.ordering_epoch,
        source_set_version=excluded.source_set_version,
        latest_row_hwm=excluded.latest_row_hwm,
        semantic_count=excluded.semantic_count,
        last_user_timestamp=excluded.last_user_timestamp,
        state=excluded.state,
        reindex_low_water=excluded.reindex_low_water,
        order_key_state=excluded.order_key_state,
        last_error='', updated_at=datetime('now')
    `).run(
      sessionId,
      projectionEpoch,
      orderingEpoch,
      Number(sourceSet.version || 0),
      Number(rowStats.hwm || 0),
      Number(rowStats.n || 0),
      rowStats.last_user_timestamp,
      delta.rebuildProjection === true || Number(sourceSet.pending || 0) > 0 ? 'catching_up' : 'ready',
      Math.max(0, Number(reindexLowWater || 0)),
      orderKeyState,
    );
    functions1._inject(options, 'after-projection');

    if (changed) {
      db.prepare(`
        INSERT INTO conversation_update_outbox
          (ctm_session_id, latest_row_hwm, latest_message_index, latest_timestamp,
           projection_epoch, reason, committed_at, published_at, attempts)
        VALUES (?, ?, ?, ?, ?, ?, datetime('now'), NULL, 0)
        ON CONFLICT(ctm_session_id) DO UPDATE SET
          latest_row_hwm=excluded.latest_row_hwm,
          latest_message_index=excluded.latest_message_index,
          latest_timestamp=excluded.latest_timestamp,
          projection_epoch=excluded.projection_epoch,
          reason=excluded.reason,
          committed_at=excluded.committed_at,
          published_at=NULL
      `).run(sessionId, Number(rowStats.hwm || projectionEpoch), Number(rowStats.max_index), rowStats.latest_timestamp, projectionEpoch, String(delta.reason || 'source-delta'));
      if (delta.provider === 'memda'
          && delta.reason !== 'memda-user-submit'
          && functions1._tableExists(db, 'memda_history_projection_manifests')
          && functions1._tableExists(db, 'session_message_rows_generations')) {
        const rowGeneration = Number(db.prepare(`
          SELECT generation FROM session_message_rows_generations WHERE ctm_session_id=?
        `).get(sessionId)?.generation || 0);
        db.prepare(`
          INSERT INTO memda_history_projection_manifests
            (ctm_session_id, projector_version, status, projection_epoch,
             row_generation, row_count, prompt_count, identity_digest,
             root_count, dangling_parent_count, cycle_count, duplicate_identity_count,
             head_uuid, built_at, error, diagnostics, checkpoints)
          VALUES (?, ?, 'building', ?, ?, ?,
            (SELECT COUNT(*) FROM session_message_rows
              WHERE ctm_session_id=? AND role='user'),
            '', 0, 0, 0, 0, '', datetime('now'), '', '', '')
          ON CONFLICT(ctm_session_id) DO UPDATE SET
            projector_version=excluded.projector_version,
            status='building',
            projection_epoch=MAX(memda_history_projection_manifests.projection_epoch,
                                 excluded.projection_epoch),
            row_generation=excluded.row_generation,
            row_count=excluded.row_count,
            prompt_count=excluded.prompt_count,
            error='',
            built_at=datetime('now')
        `).run(
          sessionId,
          S.MEMDA_HISTORY_PROJECTOR_VERSION,
          Math.max(1, projectionEpoch),
          rowGeneration,
          Number(rowStats.n || 0),
          sessionId,
        );
      }
    }
    functions1._inject(options, 'after-outbox');
    return {
      rowsInserted, rowsUpdated, rowsDeleted, rowsStaged, rowsPromoted,
      rowsRepositioned, rowsReindexed, authorityDowngradesBlocked,
      legacyRowsReconciled,
      reindexDeferred,
      reindexRowsScanned: reindexMetrics.rowsScanned,
      reindexRowsWritten: reindexMetrics.rowsWritten,
      sourceVersion, projectionEpoch, orderingEpoch,
      latestRowHwm: Number(rowStats.hwm || 0),
      latestMessageIndex: Number(rowStats.max_index ?? -1),
      sqlStatements: 4 + (delta.mutations.length * (delta.rebuildProjection === true ? 1 : 2))
        + (delta.memberProgress || []).length + (changed ? 1 : 0)
        + reindexMetrics.updateStatements,
    };
  });

  const startedAt = Date.now();
  const result = typeof transaction.immediate === 'function' ? transaction.immediate() : transaction();
  return { ...result, transactionHoldMs: Math.max(0, Date.now() - startedAt) };
}

function activateConversationSourceGeneration(db, options = {}) {
  if (!db) throw new Error('db is required');
  S.ensureConversationKernelTables(db);
  const sourceId = String(options.sourceId || '').trim();
  const generation = Math.max(1, Number(options.generation || 1));
  if (!sourceId) throw new Error('sourceId is required');
  const transaction = db.transaction(() => {
    const source = S.getConversationSource(db, sourceId);
    if (!source || source.generation !== generation) {
      throw Object.assign(new Error('conversation source generation is stale'), {
        code: 'CTM_CONVERSATION_GENERATION_STALE',
      });
    }
    const sessionId = source.canonicalSessionId;
    const contentState = db.prepare(`
      SELECT content_generation AS contentGeneration, purge_fenced AS purgeFenced
        FROM conversation_content_generations WHERE ctm_session_id=?
    `).get(sessionId) || { contentGeneration: 1, purgeFenced: 0 };
    const currentContentGeneration = Math.max(1, Number(contentState.contentGeneration || 1));
    const incomingContentGeneration = options.contentGeneration == null
      ? source.contentGeneration
      : Number(options.contentGeneration);
    if (Number(contentState.purgeFenced || 0) === 1) {
      throw Object.assign(new Error('conversation is fenced for prompt purge'), {
        code: 'CTM_CONVERSATION_PURGE_FENCED',
      });
    }
    if (source.contentGeneration !== currentContentGeneration
        || incomingContentGeneration !== currentContentGeneration) {
      throw Object.assign(new Error('conversation content generation is stale'), {
        code: 'CTM_CONVERSATION_CONTENT_GENERATION_STALE',
      });
    }
    const stagedCount = Number(db.prepare(`SELECT COUNT(*) AS n
      FROM conversation_projection_staging WHERE source_id=? AND generation=?`)
      .get(sourceId, generation)?.n || 0);
    // Activation delete scope: this DELETE used to wipe
    // every row for this source_id unconditionally, which also erased provisional live-submit
    // rows (order_key `1:...`) that were never part of THIS staged generation — a just-submitted
    // prompt landing between the staging snapshot and activation would be deleted and then not
    // re-created (activation only INSERTs from the staged rows below), leaving the prompt
    // invisible until the next import cycle re-derives it. Preserve a provisional row unless the
    // staged generation already contains the SAME message_uuid — in that case the staged
    // (canonical, ordinal-keyed) row is the correct survivor and the provisional duplicate must
    // still be deleted, or the row would double up.
    const rowsDeleted = Number(db.prepare(`DELETE FROM session_message_rows
      WHERE ctm_session_id=? AND source_id=?
        AND NOT (
          order_key LIKE '1:%'
          AND message_uuid NOT IN (
            SELECT row_uuid FROM conversation_projection_staging
             WHERE source_id=? AND generation=? AND row_uuid IS NOT NULL AND row_uuid != ''
          )
        )`).run(sessionId, sourceId, sourceId, generation).changes || 0);
    db.prepare('DELETE FROM conversation_source_manifest WHERE source_id=?').run(sourceId);
    const baseIndex = functions1._nextAppendIndex(db, sessionId);
    const inserted = db.prepare(`
      WITH ranked AS (
        SELECT s.*,
               ROW_NUMBER() OVER (
                 PARTITION BY row_uuid ORDER BY order_key, source_seq, source_event_key
               ) AS identity_rank
          FROM conversation_projection_staging s
         WHERE source_id=? AND generation=?
      ), chosen AS (
        SELECT *, ROW_NUMBER() OVER (
          ORDER BY CASE WHEN timestamp IS NULL OR timestamp = '' THEN 1 ELSE 0 END,
                   timestamp, order_key, source_seq, source_event_key
        ) - 1 AS display_offset
          FROM ranked WHERE identity_rank=1
      )
      INSERT INTO session_message_rows
        (ctm_session_id, message_index, role, text, timestamp, meta,
         source_id, source_path, source_provider, source_seq, byte_start, byte_end,
         event_hash, message_uuid, parent_uuid, parser_version,
         source_generation, source_event_key, semantic_message_key, order_key, content_overflow, kind)
      SELECT ctm_session_id, ? + display_offset, role, text, timestamp, meta,
             source_id, source_path, source_provider, source_seq, byte_start, byte_end,
             event_hash, row_uuid, parent_uuid, parser_version,
             generation, source_event_key, semantic_message_key, order_key, content_overflow, kind
        FROM chosen ORDER BY display_offset
    `).run(sourceId, generation, baseIndex);
    db.prepare(`
      INSERT INTO conversation_source_manifest
        (source_id, generation, source_event_key, semantic_message_key, row_uuid,
         content_hash, provider_order_key, projection_authority,
         last_seen_generation, tombstone, updated_at)
      SELECT source_id, generation, source_event_key, semantic_message_key, row_uuid,
             content_hash, order_key, projection_authority, generation, 0, datetime('now')
        FROM conversation_projection_staging
       WHERE source_id=? AND generation=?
    `).run(sourceId, generation);
    db.prepare('DELETE FROM conversation_projection_staging WHERE source_id=? AND generation=?')
      .run(sourceId, generation);

    const sourceVersion = source.sourceVersion + 1;
    const continuation = options.continuation === undefined
      ? String(source.continuation || '')
      : JSON.stringify(options.continuation || {});
    db.prepare(`UPDATE conversation_sources
      SET source_version=?, continuation_json=?, state='active', last_error='', updated_at=datetime('now')
      WHERE source_id=? AND generation=? AND source_version=?`)
      .run(sourceVersion, continuation, sourceId, generation, source.sourceVersion);
    const rowStats = db.prepare(`
      SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS hwm,
             COALESCE(MAX(CASE WHEN role='user' THEN timestamp ELSE '' END), '') AS last_user_timestamp,
             COALESCE(MAX(message_index), -1) AS max_index,
             COALESCE(MAX(timestamp), '') AS latest_timestamp
        FROM session_message_rows WHERE ctm_session_id=?
    `).get(sessionId) || {};
    const sourceSetVersion = Number(db.prepare(`SELECT COALESCE(SUM(source_version), 0) AS n
      FROM conversation_sources WHERE canonical_session_id=?`).get(sessionId)?.n || 0);
    const priorProjection = db.prepare(`SELECT projection_epoch, ordering_epoch
      FROM conversation_projection_state WHERE ctm_session_id=?`).get(sessionId) || {};
    const priorEpoch = Number(priorProjection.projection_epoch || 0);
    const projectionEpoch = priorEpoch + 1;
    const reindexMetrics = { rowsScanned: 0, rowsWritten: 0, updateStatements: 0 };
    const rowsReindexed = functions1._reindexDense(db, sessionId, reindexMetrics);
    const orderingEpoch = Number(priorProjection.ordering_epoch || 0)
      + ((rowsDeleted > 0 || rowsReindexed > 0) ? 1 : 0);
    // _reindexDense above ran a full (unbounded) load and dense-ified the WHOLE session, so
    // the entire row count is now a proven-dense prefix — refresh the watermark to it rather than
    // leaving a pre-switch value that this delete+reinsert may have invalidated (a per-commit
    // bounded load elsewhere would otherwise trust an unverified prefix after a generation
    // switch; _maybeReindexDense's own gap check would likely catch it too, but there is no
    // reason to rely on that when the true answer is already known here for free).
    db.prepare(`
      INSERT INTO conversation_projection_state
        (ctm_session_id, projection_epoch, ordering_epoch, source_set_version, latest_row_hwm,
         semantic_count, last_user_timestamp, state, reindex_low_water, order_key_state,
         last_error, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', ?, 'complete', '', datetime('now'))
      ON CONFLICT(ctm_session_id) DO UPDATE SET
        projection_epoch=excluded.projection_epoch,
        ordering_epoch=excluded.ordering_epoch,
        source_set_version=excluded.source_set_version,
        latest_row_hwm=excluded.latest_row_hwm,
        semantic_count=excluded.semantic_count,
        last_user_timestamp=excluded.last_user_timestamp,
        state='ready', reindex_low_water=excluded.reindex_low_water,
        order_key_state='complete',
        last_error='', updated_at=datetime('now')
    `).run(
      sessionId,
      projectionEpoch,
      orderingEpoch,
      sourceSetVersion,
      Number(rowStats.hwm || 0),
      Number(rowStats.n || 0),
      String(rowStats.last_user_timestamp || ''),
      Number(rowStats.n || 0),
    );
    db.prepare(`
      INSERT INTO conversation_update_outbox
        (ctm_session_id, latest_row_hwm, latest_message_index, latest_timestamp,
         projection_epoch, reason, committed_at, published_at, attempts)
      VALUES (?, ?, ?, ?, ?, 'generation-switch', datetime('now'), NULL, 0)
      ON CONFLICT(ctm_session_id) DO UPDATE SET
        latest_row_hwm=excluded.latest_row_hwm,
        latest_message_index=excluded.latest_message_index,
        latest_timestamp=excluded.latest_timestamp,
        projection_epoch=excluded.projection_epoch,
        reason=excluded.reason, committed_at=excluded.committed_at, published_at=NULL
    `).run(
      sessionId,
      Number(rowStats.hwm || 0),
      Number(rowStats.max_index ?? -1),
      String(rowStats.latest_timestamp || ''),
      projectionEpoch,
    );
    return {
      sourceId,
      sessionId,
      generation,
      sourceVersion,
      projectionEpoch,
      orderingEpoch,
      stagedRows: stagedCount,
      rowsDeleted,
      rowsInserted: Number(inserted.changes || 0),
      rowsReindexed,
      reindexRowsScanned: reindexMetrics.rowsScanned,
      reindexRowsWritten: reindexMetrics.rowsWritten,
      latestRowHwm: Number(rowStats.hwm || 0),
      latestMessageIndex: Number(rowStats.max_index ?? -1),
    };
  });
  const startedAt = Date.now();
  const result = typeof transaction.immediate === 'function' ? transaction.immediate() : transaction();
  // Activation replaces the session's rows wholesale (DELETE then reinsert
  // from staging). stagedCount < deletedCount means the replacement produced FEWER rows
  // than it removed — the purge-record hook the shrink gate needs. Only mark the
  // session suspect when the source HWM does NOT confirm full consumption (a fully
  // consumed source legitimately CAN produce fewer canonical rows after dedup/re-merge).
  // When the replacement is not a loss (stagedCount >= deletedCount), record a
  // single-use shrink-legitimacy marker so the next projection build's generic shrink
  // gate (which would otherwise see row_count fall against the manifest this activation
  // superseded) does not misread a legitimate full replace as suspect.
  if (functions1._projectionSourceHwmEnabled() && result?.sessionId) {
    const stagedCount = Number(result.stagedRows || 0);
    const deletedCount = Number(result.rowsDeleted || 0);
    if (stagedCount !== deletedCount) {
      console.log(
        `[memda-history] activation replaced session=${result.sessionId} source=${result.sourceId} `
          + `stagedCount=${stagedCount} deletedCount=${deletedCount}`,
      );
    }
    if (stagedCount < deletedCount) {
      let confirmedBySource = false;
      try {
        const hwm = S.readProjectionSourceHwm(db, result.sessionId);
        confirmedBySource = S.hasActiveProjectionSource(hwm)
          && hwm.ingestedBytes != null && Number(hwm.ingestedBytes) >= Number(hwm.bytes || 0);
      } catch { /* expected: best-effort source proof fails closed as unconfirmed */ }
      if (!confirmedBySource) {
        try {
          S.markProjectionSuspect(db, result.sessionId, 'activation_shrink_unconfirmed');
        } catch { /* expected: the standing sweep independently detects a stale manifest */ }
      }
    } else {
      S.recordProjectionShrinkLegitimacy(db, result.sessionId, {
        stagedCount, deletedCount, reason: 'activation_full_replace',
      });
    }
  }
  return { ...result, transactionHoldMs: Math.max(0, Date.now() - startedAt) };
}
exports.commitConversationDelta = commitConversationDelta;
exports.activateConversationSourceGeneration = activateConversationSourceGeneration;
