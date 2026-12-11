'use strict';

const fs = require('node:fs');
const transcriptSource = require('../transcript-source');
const { ingestJsonlFile, PARSER_VERSION } = require('../transcript-store');

function ensureCanonicalOwnershipMigrationSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_row_owner_migrations (
      agent_session_id TEXT PRIMARY KEY,
      owner_ctm_session_id TEXT NOT NULL,
      state TEXT NOT NULL,
      last_alias_row_id INTEGER NOT NULL DEFAULT 0,
      duplicate_rows_removed INTEGER NOT NULL DEFAULT 0,
      canonical_rows_added INTEGER NOT NULL DEFAULT 0,
      unmatched_rows INTEGER NOT NULL DEFAULT 0,
      parser_version INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_session_row_owner_migrations_state
      ON session_row_owner_migrations(state, updated_at);
  `);
}

function aliasCount(db, agentId) {
  return Number(db.prepare(
    'SELECT COUNT(*) AS n FROM session_message_rows WHERE ctm_session_id = ?'
  ).get(agentId)?.n || 0);
}

function coverageProof(db, agentId, ownerId) {
  const files = db.prepare(`
    SELECT jsonl_path, size, offset, partial_line, parser_version
      FROM transcript_files
     WHERE agent_session_id = ?
  `).all(agentId);
  if (!files.length) return { complete: false, reason: 'source cursor missing', files: [] };
  for (const file of files) {
    let observedSize = Number(file.size || 0);
    const observed = transcriptSource.statTranscriptSync(file.jsonl_path, { db });
    if (!observed.exists) return { complete: false, reason: 'source file unavailable', files };
    observedSize = observed.size;
    if (Number(file.offset || 0) < observedSize || String(file.partial_line || '')) {
      return { complete: false, reason: 'source cursor not at EOF', files };
    }
  }
  const eventHwm = Number(db.prepare(`
    SELECT COALESCE(MAX(hwm), 0) AS hwm
      FROM (
        SELECT COALESCE(MAX(id), 0) AS hwm FROM transcript_events WHERE ctm_session_id = ?
        UNION ALL
        SELECT COALESCE(MAX(id), 0) AS hwm FROM transcript_events WHERE agent_session_id = ?
      )
  `).get(ownerId, agentId)?.hwm || 0);
  const rowHwm = Number(db.prepare(`
    SELECT COALESCE(max_event_id, 0) AS hwm
      FROM transcript_row_backfill_cursors
     WHERE ctm_session_id = ?
  `).get(ownerId)?.hwm || 0);
  if (eventHwm > rowHwm) {
    return { complete: false, reason: 'row coverage cursor behind transcript events', files, eventHwm, rowHwm };
  }
  return { complete: true, files, eventHwm, rowHwm };
}

function deleteProvenDuplicateBatch(db, agentId, ownerId, options = {}) {
  const afterId = Math.max(0, Number(options.afterId || 0));
  const batchSize = Math.max(1, Math.min(1000, Number(options.batchSize || 100)));
  const aliases = db.prepare(`
    SELECT id, message_uuid, event_hash
      FROM session_message_rows
     WHERE ctm_session_id = ? AND id > ?
     ORDER BY id
     LIMIT ?
  `).all(agentId, afterId, batchSize);
  const byUuid = db.prepare(`
    SELECT 1 FROM session_message_rows
     WHERE ctm_session_id = ? AND message_uuid = ? AND message_uuid != ''
     LIMIT 1
  `);
  const byHash = db.prepare(`
    SELECT 1 FROM session_message_rows
     WHERE ctm_session_id = ? AND event_hash = ? AND event_hash != ''
     LIMIT 1
  `);
  const duplicateIds = [];
  for (const row of aliases) {
    const uuid = String(row.message_uuid || '');
    const hash = String(row.event_hash || '');
    if ((uuid && byUuid.get(ownerId, uuid)) || (hash && byHash.get(ownerId, hash))) {
      duplicateIds.push(Number(row.id));
    }
  }
  if (duplicateIds.length) {
    const placeholders = duplicateIds.map(() => '?').join(',');
    db.prepare(`DELETE FROM session_message_rows WHERE id IN (${placeholders})`).run(...duplicateIds);
  }
  return {
    removed: duplicateIds.length,
    scanned: aliases.length,
    exhausted: aliases.length < batchSize,
    lastAliasRowId: aliases.length ? Number(aliases[aliases.length - 1].id) : afterId,
  };
}

function updateState(db, values) {
  db.prepare(`
    INSERT INTO session_row_owner_migrations (
      agent_session_id, owner_ctm_session_id, state, last_alias_row_id,
      duplicate_rows_removed, canonical_rows_added, unmatched_rows,
      parser_version, last_error, updated_at
    ) VALUES (@agent, @owner, @state, @lastAliasRowId, @duplicates, @added,
              @unmatched, @parserVersion, @error, datetime('now'))
    ON CONFLICT(agent_session_id) DO UPDATE SET
      owner_ctm_session_id = excluded.owner_ctm_session_id,
      state = excluded.state,
      last_alias_row_id = excluded.last_alias_row_id,
      duplicate_rows_removed = session_row_owner_migrations.duplicate_rows_removed + excluded.duplicate_rows_removed,
      canonical_rows_added = session_row_owner_migrations.canonical_rows_added + excluded.canonical_rows_added,
      unmatched_rows = excluded.unmatched_rows,
      parser_version = excluded.parser_version,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
  `).run(values);
}

function replayCanonicalSource(db, candidate, proof, options) {
  let added = 0;
  const maxBytes = Math.max(64 * 1024, Number(options.maxBytesPerSource || 1024 * 1024));
  for (const file of proof.files.slice(0, Math.max(1, Number(options.maxFilesPerSource || 1)))) {
    db.prepare(`
      UPDATE transcript_files
         SET offset = 0, partial_line = '', parser_version = 0, status = 'ok', last_error = ''
       WHERE jsonl_path = ? AND parser_version < ?
    `).run(file.jsonl_path, PARSER_VERSION);
    const result = ingestJsonlFile(db, {
      filePath: file.jsonl_path,
      agentSessionId: candidate.agentId,
      ctmSessionId: candidate.ownerId,
      provider: candidate.provider || 'codex',
      maxBytes,
      ingestBudgetMs: Math.max(10, Number(options.ingestBudgetMs || 100)),
      shouldYieldToUrgent: options.shouldYieldToUrgent,
    });
    added += Number(result.sessionRowsInserted || 0);
  }
  return added;
}

function runCanonicalOwnershipMigration(db, options = {}) {
  ensureCanonicalOwnershipMigrationSchema(db);
  const limit = Math.max(1, Math.min(500, Number(options.limit || 20)));
  const batchSize = Math.max(1, Math.min(1000, Number(options.batchSize || 100)));
  // CROSS-DOMAIN candidate selection. This whole migration re-keys FIREHOSE rows
  // (session_message_rows / transcript_files / transcript_events / session_row_owner_migrations),
  // all served by `db` (the base owner-worker handle). The ONLY core table is agent_sessions,
  // read once to enumerate ownership. Post-flip agent_sessions lives in core.db, so the original
  // single statement (agent_sessions ⋈ session_row_owner_migrations, with transcript_files /
  // session_message_rows subqueries) cannot run as one query. Split it: candidate owners from the
  // core handle (options.coreDb; falls back to `db`, identical flag-off / pre-flip), then enrich
  // provider / migration-state / has-rows from the firehose handle and reproduce the original
  // ORDER BY (state priority, then migration updated_at ASC, then agent_session_id) + LIMIT in JS.
  const coreDb = options.coreDb || db;
  const coreCandidates = coreDb.prepare(`
    SELECT agent_session_id AS agentId, ctm_session_id AS ownerId
      FROM agent_sessions
     WHERE ctm_session_id IS NOT NULL
       AND ctm_session_id != ''
       AND ctm_session_id != agent_session_id
  `).all();
  const providerFor = db.prepare(
    'SELECT provider FROM transcript_files WHERE agent_session_id = ? ORDER BY updated_at DESC LIMIT 1',
  );
  const migStateFor = db.prepare(
    'SELECT state, last_alias_row_id, updated_at FROM session_row_owner_migrations WHERE agent_session_id = ?',
  );
  const hasRowsFor = db.prepare(
    'SELECT 1 FROM session_message_rows WHERE ctm_session_id = ? LIMIT 1',
  );
  const STATE_RANK = { reconciling: 0, '': 1, waiting_source: 2, blocked: 3 };
  const enriched = [];
  for (const c of coreCandidates) {
    if (!hasRowsFor.get(c.agentId)) continue; // EXISTS session_message_rows WHERE ctm_session_id = agentId
    const mig = migStateFor.get(c.agentId) || {};
    enriched.push({
      agentId: c.agentId,
      ownerId: c.ownerId,
      provider: String(providerFor.get(c.agentId)?.provider || 'codex'),
      migrationState: String(mig.state || ''),
      lastAliasRowId: Number(mig.last_alias_row_id || 0),
      _updatedAt: String(mig.updated_at || ''),
    });
  }
  enriched.sort((a, b) => {
    const ra = STATE_RANK[a.migrationState] ?? 4;
    const rb = STATE_RANK[b.migrationState] ?? 4;
    if (ra !== rb) return ra - rb;
    if (a._updatedAt !== b._updatedAt) return a._updatedAt < b._updatedAt ? -1 : 1; // updated_at ASC
    return String(a.agentId).localeCompare(String(b.agentId));
  });
  const candidates = enriched.slice(0, limit);
  const summary = {
    scanned: candidates.length,
    complete: 0,
    waiting: 0,
    reconciling: 0,
    blocked: 0,
    duplicatesRemoved: 0,
    canonicalRowsAdded: 0,
    remaining: 0,
    processed: 0,
    yieldedToUrgent: false,
  };

  for (const candidate of candidates) {
    if (options.shouldYieldToUrgent?.()) {
      summary.yieldedToUrgent = true;
      break;
    }
    summary.processed += 1;
    const proof = coverageProof(db, candidate.agentId, candidate.ownerId);
    if (!proof.complete) {
      const unmatched = aliasCount(db, candidate.agentId);
      if (candidate.migrationState === 'reconciling'
          && proof.reason === 'source cursor not at EOF'
          && options.replaySources !== false) {
        const added = replayCanonicalSource(db, candidate, proof, options);
        updateState(db, {
          agent: candidate.agentId, owner: candidate.ownerId, state: 'reconciling',
          lastAliasRowId: 0, duplicates: 0, added, unmatched,
          parserVersion: PARSER_VERSION, error: 'canonical source replay in progress',
        });
        summary.reconciling += 1;
        summary.canonicalRowsAdded += added;
        summary.remaining += unmatched;
        continue;
      }
      updateState(db, {
        agent: candidate.agentId, owner: candidate.ownerId, state: 'waiting_source',
        lastAliasRowId: 0, duplicates: 0, added: 0, unmatched,
        parserVersion: PARSER_VERSION, error: proof.reason,
      });
      summary.waiting += 1;
      summary.remaining += unmatched;
      continue;
    }

    const afterId = candidate.migrationState === 'reconciling'
      ? Number(candidate.lastAliasRowId || 0)
      : 0;
    const batch = deleteProvenDuplicateBatch(db, candidate.agentId, candidate.ownerId, {
      afterId,
      batchSize,
    });
    const removed = batch.removed;
    let unmatched = aliasCount(db, candidate.agentId);
    let added = 0;
    summary.duplicatesRemoved += removed;
    summary.remaining += unmatched;
    if (unmatched === 0) {
      updateState(db, {
        agent: candidate.agentId, owner: candidate.ownerId, state: 'complete',
        lastAliasRowId: 0, duplicates: removed, added, unmatched: 0,
        parserVersion: PARSER_VERSION, error: '',
      });
      summary.complete += 1;
    } else if (!batch.exhausted) {
      updateState(db, {
        agent: candidate.agentId, owner: candidate.ownerId, state: 'reconciling',
        lastAliasRowId: batch.lastAliasRowId, duplicates: removed, added: 0, unmatched,
        parserVersion: PARSER_VERSION, error: 'bounded duplicate scan in progress',
      });
      summary.reconciling += 1;
    } else {
      const needsParserReplay = proof.files.some((file) => Number(file.parser_version || 0) < PARSER_VERSION);
      if (needsParserReplay && options.replaySources !== false) {
        added = replayCanonicalSource(db, candidate, proof, options);
        updateState(db, {
          agent: candidate.agentId, owner: candidate.ownerId, state: 'reconciling',
          lastAliasRowId: 0, duplicates: removed, added, unmatched,
          parserVersion: PARSER_VERSION, error: 'canonical source replay started',
        });
        summary.canonicalRowsAdded += added;
        summary.reconciling += 1;
      } else {
        updateState(db, {
          agent: candidate.agentId, owner: candidate.ownerId, state: 'blocked',
          lastAliasRowId: batch.lastAliasRowId, duplicates: removed, added: 0, unmatched,
          parserVersion: PARSER_VERSION,
          error: `${unmatched} unmatched renderable alias row(s); preserved for operator review`,
        });
        summary.blocked += 1;
      }
    }
  }
  return summary;
}

module.exports = {
  ensureCanonicalOwnershipMigrationSchema,
  runCanonicalOwnershipMigration,
};
