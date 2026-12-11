'use strict';

const crypto = require('node:crypto');

const TRACKED_ARTIFACT_STORES = new Set(['memories', 'knowledge', 'shadow_results', 'coding_agent_sessions',
  'model_usage_ledger', 'agent_actions']);
const SUPPORTED_ARTIFACT_STORES = TRACKED_ARTIFACT_STORES;

// Additive-only column probe, replacing the
// try/catch-ALTER pattern this function used to use for the same two columns —
// explicit and matches _tableHasColumn's PRAGMA table_info probe used elsewhere in
// this file.
function _columnExists(db, table, column) { return db.prepare(`PRAGMA table_info(${_quotedIdentifier(table)})`).all().some((row) => String(row.name) === String(column)); }

// Additive-only: CREATE IF NOT EXISTS + column probes. The one-time destructive
// PK-arity rebuild of conversation_artifact_provenance (3-col PK -> 7-col PK) that
// used to live here now runs exactly once, as MIGRATIONS[58] in brain.js — see that
// migration's comment for why it must be additive/idempotent, not a
// RENAME/DROP table rebuild. Historical replay end-state (a DB that walked through
// migrations 49/50 calling this function, then 58) is proven identical to a fresh
// install (baseline + ensures) by tests/migration-baseline-parity.test.js.
function ensurePromptPurgeSchema(db) {
  if (!_columnExists(db, 'conversation_sessions', 'content_generation')) {
    db.prepare('ALTER TABLE conversation_sessions ADD COLUMN content_generation INTEGER NOT NULL DEFAULT 1').run();
  }
  if (!_columnExists(db, 'conversation_sessions', 'purge_fenced')) {
    db.prepare('ALTER TABLE conversation_sessions ADD COLUMN purge_fenced INTEGER NOT NULL DEFAULT 0').run();
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_artifact_provenance (
      artifact_store TEXT NOT NULL,
      artifact_type TEXT NOT NULL,
      artifact_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      origin_turn_id TEXT NOT NULL DEFAULT '',
      origin_attempt_id TEXT NOT NULL DEFAULT '',
      source_message_id TEXT NOT NULL DEFAULT '',
      content_generation INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (
        artifact_store, artifact_type, artifact_id, session_id,
        origin_turn_id, origin_attempt_id, source_message_id
      )
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_artifact_origin_turn
      ON conversation_artifact_provenance(origin_turn_id, session_id);
    CREATE INDEX IF NOT EXISTS idx_conversation_artifact_origin_attempt
      ON conversation_artifact_provenance(origin_attempt_id, session_id);
    CREATE INDEX IF NOT EXISTS idx_conversation_artifact_source
      ON conversation_artifact_provenance(source_message_id, session_id);
    CREATE TABLE IF NOT EXISTS conversation_attachment_refs (
      session_id TEXT NOT NULL,
      owner_turn_id TEXT NOT NULL DEFAULT '',
      owner_attempt_id TEXT NOT NULL DEFAULT '',
      source_message_id TEXT NOT NULL DEFAULT '',
      attachment_id TEXT NOT NULL,
      revision_id TEXT NOT NULL DEFAULT '',
      content_hash TEXT NOT NULL DEFAULT '',
      storage_object_id TEXT NOT NULL DEFAULT '',
      content_generation INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (session_id, attachment_id, revision_id, owner_turn_id, owner_attempt_id)
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_attachment_owner_turn
      ON conversation_attachment_refs(owner_turn_id, session_id);
    CREATE INDEX IF NOT EXISTS idx_conversation_attachment_owner_attempt
      ON conversation_attachment_refs(owner_attempt_id, session_id);
  `);
}

// The one-time destructive PK-arity rebuild,
// moved out of ensurePromptPurgeSchema (an ensures entry, which must stay
// additive/idempotent) into MIGRATIONS[58] (brain.js), which runs exactly
// once per DB. Kept idempotent itself via the same PK-arity probe: a DB whose PK is
// already 7 columns (already rebuilt, or a fresh install where
// ensurePromptPurgeSchema's CREATE TABLE already lands on the 7-col shape) is a no-op —
// this is what makes it safe for a forced re-run to SKIP this step (rerunSafe:false)
// without correctness depending on the skip: if it ever did run again, it would just
// find primaryKey.length === 7 and return.
function rebuildArtifactProvenancePkArity(db) {
  const primaryKey = db.prepare('PRAGMA table_info(conversation_artifact_provenance)').all()
    .filter((row) => Number(row.pk) > 0)
    .sort((a, b) => Number(a.pk) - Number(b.pk))
    .map((row) => row.name);
  if (primaryKey.length !== 3) return;
  db.exec(`
    ALTER TABLE conversation_artifact_provenance RENAME TO conversation_artifact_provenance_v1;
    DROP INDEX IF EXISTS idx_conversation_artifact_origin_turn;
    DROP INDEX IF EXISTS idx_conversation_artifact_origin_attempt;
    DROP INDEX IF EXISTS idx_conversation_artifact_source;
    CREATE TABLE conversation_artifact_provenance (
      artifact_store TEXT NOT NULL, artifact_type TEXT NOT NULL, artifact_id TEXT NOT NULL,
      session_id TEXT NOT NULL, origin_turn_id TEXT NOT NULL DEFAULT '',
      origin_attempt_id TEXT NOT NULL DEFAULT '', source_message_id TEXT NOT NULL DEFAULT '',
      content_generation INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (artifact_store,artifact_type,artifact_id,session_id,origin_turn_id,origin_attempt_id,source_message_id)
    );
    INSERT OR IGNORE INTO conversation_artifact_provenance
      SELECT * FROM conversation_artifact_provenance_v1;
    DROP TABLE conversation_artifact_provenance_v1;
    CREATE INDEX idx_conversation_artifact_origin_turn
      ON conversation_artifact_provenance(origin_turn_id,session_id);
    CREATE INDEX idx_conversation_artifact_origin_attempt
      ON conversation_artifact_provenance(origin_attempt_id,session_id);
    CREATE INDEX idx_conversation_artifact_source
      ON conversation_artifact_provenance(source_message_id,session_id);
  `);
}

function _tableExists(db, table) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
}

function _all(db, sql, ...params) {
  try { return db.prepare(sql).all(...params); } catch { return []; }
}

function _ids(values) {
  return Array.from(new Set(values.map(String).filter(Boolean))).sort();
}

function _jsonIds(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? _ids(parsed) : [];
  } catch {
    return [];
  }
}

function _tableHasColumn(db, table, column) {
  if (!_tableExists(db, table)) return false;
  return db.prepare(`PRAGMA table_info(${_quotedIdentifier(table)})`).all()
    .some((row) => String(row.name) === String(column));
}

function _storedChatAttachments(db, sourceMessageIds) {
  if (!sourceMessageIds.length || !_tableHasColumn(db, 'chat_messages', 'attachments')) {
    return { attachments: [], unqualified: 0 };
  }
  const rows = db.prepare(`SELECT id,attachments FROM chat_messages
    WHERE id IN (${_placeholders(sourceMessageIds.length)})`).all(...sourceMessageIds);
  const attachments = [];
  let unqualified = 0;
  for (const row of rows) {
    if (row.attachments == null || row.attachments === '') continue;
    let parsed;
    try { parsed = typeof row.attachments === 'string' ? JSON.parse(row.attachments) : row.attachments; } catch {
      unqualified += 1;
      continue;
    }
    if (!Array.isArray(parsed)) {
      unqualified += 1;
      continue;
    }
    for (let index = 0; index < parsed.length; index += 1) {
      const item = parsed[index] || {};
      const objectId = String(item.path || item.objectId || item.storageObjectId || '').trim();
      if (!objectId) {
        unqualified += 1;
        continue;
      }
      attachments.push({
        id: `chat-message:${row.id}:${index}`,
        revisionId: String(item.revisionId || ''),
        objectId,
        ownerMessageId: String(row.id),
      });
    }
  }
  return { attachments, unqualified };
}

function registerArtifactProvenance(db, input = {}) {
  ensurePromptPurgeSchema(db);
  const artifactStore = String(input.artifactStore || input.artifact_store || '').trim();
  const artifactType = String(input.artifactType || input.artifact_type || '').trim();
  const artifactId = String(input.artifactId || input.artifact_id || '').trim();
  const sessionId = String(input.sessionId || input.session_id || '').trim();
  const originTurnId = String(input.originTurnId || input.origin_turn_id || '').trim();
  const originAttemptId = String(input.originAttemptId || input.origin_attempt_id || '').trim();
  const sourceMessageId = String(input.sourceMessageId || input.source_message_id || '').trim();
  const contentGeneration = Number(input.contentGeneration || input.content_generation || 0);
  if (!artifactStore || !artifactType || !artifactId || !sessionId
      || (!originTurnId && !originAttemptId && !sourceMessageId) || !Number.isInteger(contentGeneration)) {
    throw Object.assign(new Error('Prompt-derived artifacts require exact provenance'), {
      code: 'prompt_provenance_required',
    });
  }
  const session = db.prepare('SELECT content_generation,purge_fenced FROM conversation_sessions WHERE id=?').get(sessionId);
  if (session?.purge_fenced) {
    throw Object.assign(new Error('Conversation is fenced for prompt purge'), { code: 'conversation_purge_fenced' });
  }
  if (!session || Number(session.content_generation) !== contentGeneration) {
    throw Object.assign(new Error('Artifact provenance generation is stale'), { code: 'generation_changed' });
  }
  const exact = (originTurnId && db.prepare('SELECT 1 FROM conversation_turns WHERE id=? AND session_id=?').get(originTurnId, sessionId))
    || (originAttemptId && db.prepare('SELECT 1 FROM conversation_attempts WHERE id=? AND session_id=?').get(originAttemptId, sessionId))
    || (sourceMessageId && db.prepare('SELECT 1 FROM conversation_item_sources WHERE source_message_id=? AND session_id=?').get(sourceMessageId, sessionId));
  if (!exact) {
    throw Object.assign(new Error('Artifact provenance does not resolve in the owning session'), {
      code: 'prompt_provenance_required',
    });
  }
  db.prepare(`INSERT INTO conversation_artifact_provenance (
    artifact_store,artifact_type,artifact_id,session_id,origin_turn_id,origin_attempt_id,
    source_message_id,content_generation
  ) VALUES (?,?,?,?,?,?,?,?)
  ON CONFLICT(artifact_store,artifact_type,artifact_id,session_id,origin_turn_id,origin_attempt_id,source_message_id)
  DO UPDATE SET content_generation=excluded.content_generation`).run(
    artifactStore, artifactType, artifactId, sessionId, originTurnId, originAttemptId,
    sourceMessageId, contentGeneration,
  );
  return { artifactStore, artifactType, artifactId, contentGeneration };
}

function fencePromptFamily(db, closure, { expectedGenerations = {} } = {}) {
  ensurePromptPurgeSchema(db);
  if (!closure || closure.absent) return { generations: {} };
  const sessionIds = _ids(closure.sessions || []);
  const transaction = db.transaction(() => {
    for (const sessionId of sessionIds) {
      const row = db.prepare('SELECT content_generation,purge_fenced FROM conversation_sessions WHERE id=?')
        .get(sessionId);
      const current = Number(row?.content_generation || 0);
      const expected = Number(expectedGenerations[sessionId] ?? closure.generations?.[sessionId] ?? 0);
      const replay = current === expected + 1 && Number(row?.purge_fenced || 0) === 1;
      if (!current || (!replay && (row?.purge_fenced || current !== expected))) {
        throw Object.assign(new Error('Conversation content generation changed'), { code: 'generation_changed' });
      }
    }
    for (const sessionId of sessionIds) {
      const row = db.prepare('SELECT content_generation,purge_fenced FROM conversation_sessions WHERE id=?')
        .get(sessionId);
      const expected = Number(expectedGenerations[sessionId] ?? closure.generations?.[sessionId] ?? 0);
      if (Number(row?.content_generation) === expected + 1 && Number(row?.purge_fenced || 0) === 1) continue;
      db.prepare(`UPDATE conversation_sessions
        SET content_generation=content_generation+1,purge_fenced=1,updated_at=datetime('now') WHERE id=?`)
        .run(sessionId);
    }
  });
  transaction.immediate ? transaction.immediate() : transaction();
  return {
    generations: Object.fromEntries(sessionIds.map((sessionId) => [sessionId, Number(
      db.prepare('SELECT content_generation FROM conversation_sessions WHERE id=?').get(sessionId)?.content_generation || 0,
    )])),
  };
}

function releasePromptFamilyFence(db, closure) {
  ensurePromptPurgeSchema(db);
  const sessionIds = _ids(closure?.sessions || []);
  const transaction = db.transaction(() => {
    for (const sessionId of sessionIds) {
      db.prepare(`UPDATE conversation_sessions SET purge_fenced=0,updated_at=datetime('now')
        WHERE id=?`).run(sessionId);
    }
  });
  transaction.immediate ? transaction.immediate() : transaction();
  return { released: sessionIds.length };
}

function resolvePromptFamilyClosure(db, { sessionId, sourceMessageId } = {}) {
  ensurePromptPurgeSchema(db);
  const session = String(sessionId || '').trim();
  const source = String(sourceMessageId || '').trim();
  if (!session || !source) throw Object.assign(new Error('sessionId and sourceMessageId are required'), { code: 'prompt_identity_required' });
  const alias = db.prepare(`SELECT item_type,item_id FROM conversation_item_sources
    WHERE session_id=? AND source_message_id=?`).get(session, source);
  let seedTurnId = '';
  if (alias?.item_type === 'turn') seedTurnId = String(alias.item_id);
  if (alias?.item_type === 'attempt') {
    seedTurnId = String(db.prepare('SELECT turn_id FROM conversation_attempts WHERE id=? AND session_id=?')
      .get(alias.item_id, session)?.turn_id || '');
  }
  if (!seedTurnId) {
    seedTurnId = String(db.prepare(`SELECT id FROM conversation_turns
      WHERE session_id=? AND source_message_id=?`).get(session, source)?.id || '');
  }
  if (!seedTurnId) return { absent: true, sessions: [], turns: [], attempts: [], sourceMessageIds: [], artifacts: [], attachments: [], impact: {} };

  const turns = _all(db, `SELECT id,session_id,parent_turn_id,edit_of_turn_id,retry_of_turn_id,origin_turn_id
    FROM conversation_turns`);
  const attempts = _all(db, `SELECT id,session_id,turn_id,origin_attempt_id FROM conversation_attempts`);
  const sessions = _all(db, `SELECT id,parent_session_id,forked_from_turn_id,content_generation FROM conversation_sessions`);
  const turnIds = new Set([seedTurnId]);
  const attemptIds = new Set();
  const sessionIds = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const turn of turns) {
      const turnId = String(turn.id);
      const familyRefs = [turn.edit_of_turn_id, turn.retry_of_turn_id, turn.origin_turn_id]
        .map((value) => String(value || '')).filter(Boolean);
      if (turnIds.has(turnId)) {
        for (const referenceId of familyRefs) {
          if (!turnIds.has(referenceId)) {
            turnIds.add(referenceId);
            changed = true;
          }
        }
      }
      const linkedFamily = familyRefs.some((referenceId) => turnIds.has(referenceId));
      const descendant = turnIds.has(String(turn.parent_turn_id || ''));
      if ((linkedFamily || descendant) && !turnIds.has(turnId)) {
        turnIds.add(turnId);
        changed = true;
      }
      if (turnIds.has(turnId)) sessionIds.add(String(turn.session_id));
    }
    for (const attempt of attempts) {
      if (turnIds.has(String(attempt.turn_id)) || attemptIds.has(String(attempt.origin_attempt_id || ''))) {
        if (!attemptIds.has(String(attempt.id))) {
          attemptIds.add(String(attempt.id));
          changed = true;
        }
        sessionIds.add(String(attempt.session_id));
      }
      if (attemptIds.has(String(attempt.id))) {
        for (const candidate of attempts) {
          if (String(candidate.origin_attempt_id || '') === String(attempt.id) && !attemptIds.has(String(candidate.id))) {
            attemptIds.add(String(candidate.id));
            changed = true;
          }
        }
      }
    }
    for (const fork of sessions) {
      if (turnIds.has(String(fork.forked_from_turn_id || ''))) {
        for (const turn of turns) {
          if (String(turn.session_id) === String(fork.id) && !turnIds.has(String(turn.id))) {
            turnIds.add(String(turn.id));
            changed = true;
          }
        }
      }
    }
  }

  const aliases = _all(db, `SELECT session_id,source_message_id,item_type,item_id
    FROM conversation_item_sources`).filter((row) => (
    (row.item_type === 'turn' && turnIds.has(String(row.item_id)))
    || (row.item_type === 'attempt' && attemptIds.has(String(row.item_id)))
  ));
  for (const row of aliases) sessionIds.add(String(row.session_id));
  const artifacts = _all(db, 'SELECT * FROM conversation_artifact_provenance').filter((row) => (
    turnIds.has(String(row.origin_turn_id || ''))
    || attemptIds.has(String(row.origin_attempt_id || ''))
    || aliases.some((aliasRow) => String(aliasRow.source_message_id) === String(row.source_message_id || ''))
  ));
  const attachmentRefs = _all(db, 'SELECT * FROM conversation_attachment_refs').filter((row) => (
    turnIds.has(String(row.owner_turn_id || ''))
    || attemptIds.has(String(row.owner_attempt_id || ''))
    || aliases.some((aliasRow) => String(aliasRow.source_message_id) === String(row.source_message_id || ''))
  ));
  const sourceMessageIds = _ids([source, ...aliases.map((row) => row.source_message_id)]);
  const storedMedia = _storedChatAttachments(db, sourceMessageIds);
  const artifactRows = Array.from(new Map(artifacts.map((row) => {
    const artifact = { store: row.artifact_store, type: row.artifact_type, id: row.artifact_id };
    return [`${artifact.store}\0${artifact.type}\0${artifact.id}`, artifact];
  })).values());
  const memoryIds = new Set(artifactRows.filter((row) => row.store === 'memories').map((row) => row.id));
  if (memoryIds.size && _tableExists(db, 'knowledge')) {
    for (const row of _all(db, 'SELECT id,source_memory_ids FROM knowledge')) {
      if (_jsonIds(row.source_memory_ids).some((id) => memoryIds.has(id))
          && !artifactRows.some((item) => item.store === 'knowledge' && item.id === String(row.id))) {
        artifactRows.push({ store: 'knowledge', type: 'knowledge', id: String(row.id) });
      }
    }
  }
  for (const artifact of artifactRows) {
    if (artifact.store === 'memories' && _tableExists(db, 'memories')) {
      artifact.storageRowid = Number(db.prepare('SELECT rowid FROM memories WHERE CAST(id AS TEXT)=?').get(artifact.id)?.rowid || 0);
      if (_tableExists(db, 'embedding_map')) {
        artifact.embeddingRowids = _all(db, 'SELECT rowid FROM embedding_map WHERE CAST(entity_id AS TEXT)=?', artifact.id)
          .map((row) => Number(row.rowid)).filter(Number.isInteger);
      }
    }
    if (artifact.store === 'knowledge' && _tableExists(db, 'embedding_map')) {
      artifact.embeddingRowids = _all(db, 'SELECT rowid FROM embedding_map WHERE CAST(entity_id AS TEXT)=?', artifact.id)
        .map((row) => Number(row.rowid)).filter(Number.isInteger);
    }
  }
  artifactRows.sort((a, b) => `${a.store}:${a.type}:${a.id}`.localeCompare(`${b.store}:${b.type}:${b.id}`));
  const closure = {
    absent: false,
    sessions: _ids(Array.from(sessionIds)),
    turns: _ids(Array.from(turnIds)),
    attempts: _ids(Array.from(attemptIds)),
    sourceMessageIds,
    artifacts: artifactRows,
    attachments: Array.from(new Map([
      ...attachmentRefs.map((row) => ({
        id: row.attachment_id,
        revisionId: row.revision_id,
        objectId: row.storage_object_id,
        ownerMessageId: row.source_message_id,
      })),
      ...storedMedia.attachments,
    ].map((item) => [
      `${item.ownerMessageId}\0${item.objectId}\0${item.revisionId}`,
      item,
    ]))).map((entry) => entry[1]),
    mediaUnqualifiedCount: storedMedia.unqualified,
  };
  closure.generations = Object.fromEntries(closure.sessions.map((id) => [id, Number(
    sessions.find((row) => String(row.id) === id)?.content_generation || 1,
  )]));
  closure.impact = {
    versions: closure.turns.length,
    responses: closure.attempts.length,
    laterTurns: Math.max(0, closure.turns.length - 1),
    forks: closure.sessions.filter((id) => id !== session).length,
    attachments: closure.attachments.length,
    artifacts: closure.artifacts.length,
  };
  closure.digest = crypto.createHash('sha256').update(JSON.stringify({
    sessions: closure.sessions,
    turns: closure.turns,
    attempts: closure.attempts,
    sourceMessageIds: closure.sourceMessageIds,
    artifacts: closure.artifacts,
    attachments: closure.attachments,
    mediaUnqualifiedCount: closure.mediaUnqualifiedCount,
    generations: closure.generations,
  })).digest('hex');
  return closure;
}

function promptPurgeReadiness(db) {
  ensurePromptPurgeSchema(db);
  const legacy = Number(db.prepare(`SELECT
    (SELECT COUNT(*) FROM conversation_turns WHERE deleted_at IS NOT NULL OR erased_at IS NOT NULL)
    + (SELECT COUNT(*) FROM conversation_attempts WHERE deleted_at IS NOT NULL OR erased_at IS NOT NULL) AS n`).get()?.n || 0);
  const uncovered = [];
  const addUncovered = (store, sql) => {
    if (!_tableExists(db, store)) return;
    const count = Number(db.prepare(sql).get()?.n || 0);
    if (count) uncovered.push({ store, count });
  };
  addUncovered('memories', `SELECT COUNT(*) AS n FROM memories m
    WHERE m.source IN ('memda-jsonl','memda-coding')
      AND NOT EXISTS (SELECT 1 FROM conversation_artifact_provenance p
        WHERE p.artifact_store='memories' AND p.artifact_id=CAST(m.id AS TEXT))`);
  addUncovered('knowledge', `SELECT COUNT(*) AS n FROM knowledge k
    WHERE EXISTS (SELECT 1 FROM json_each(COALESCE(k.source_memory_ids,'[]')) source
      JOIN conversation_artifact_provenance memory_provenance
        ON memory_provenance.artifact_store='memories'
       AND memory_provenance.artifact_id=CAST(source.value AS TEXT))
      AND NOT EXISTS (SELECT 1 FROM conversation_artifact_provenance p
        WHERE p.artifact_store='knowledge' AND p.artifact_id=CAST(k.id AS TEXT))`);
  addUncovered('shadow_results', `SELECT COUNT(*) AS n FROM shadow_results a
    WHERE EXISTS (SELECT 1 FROM conversation_sessions s WHERE s.id=CAST(a.session_id AS TEXT))
      AND NOT EXISTS (SELECT 1 FROM conversation_artifact_provenance p
        WHERE p.artifact_store='shadow_results' AND p.artifact_id=CAST(a.id AS TEXT))`);
  addUncovered('coding_agent_sessions', `SELECT COUNT(*) AS n FROM coding_agent_sessions a
    WHERE EXISTS (SELECT 1 FROM conversation_sessions s WHERE s.id=CAST(a.session_id AS TEXT))
      AND NOT EXISTS (SELECT 1 FROM conversation_artifact_provenance p
        WHERE p.artifact_store='coding_agent_sessions' AND p.artifact_id=CAST(a.id AS TEXT))`);
  addUncovered('model_usage_ledger', `SELECT COUNT(*) AS n FROM model_usage_ledger a
    WHERE EXISTS (SELECT 1 FROM conversation_sessions s WHERE s.id=CAST(a.session_id AS TEXT))
      AND NOT EXISTS (SELECT 1 FROM conversation_artifact_provenance p
        WHERE p.artifact_store='model_usage_ledger' AND p.artifact_id=CAST(a.id AS TEXT))`);
  // The `agent_actions` coverage check is gone with the
  // table (migration 97). It was already a no-op on any brain that had run the
  // drop — `addUncovered` skips a store whose table is absent.
  const provenanceIncomplete = uncovered.reduce((sum, row) => sum + row.count, 0);
  const unsupportedArtifactStores = _all(db, `SELECT artifact_store,COUNT(*) AS n
    FROM conversation_artifact_provenance GROUP BY artifact_store`)
    .filter((row) => !SUPPORTED_ARTIFACT_STORES.has(String(row.artifact_store)))
    .reduce((sum, row) => sum + Number(row.n || 0), 0);
  return {
    ready: legacy === 0 && provenanceIncomplete === 0 && unsupportedArtifactStores === 0,
    legacyReversibleItems: legacy,
    provenanceIncomplete,
    uncoveredStores: uncovered.sort((a, b) => a.store.localeCompare(b.store)),
    unsupportedArtifactStores,
    reason: legacy ? 'legacy_reversible_data' : (provenanceIncomplete ? 'provenance_incomplete'
      : (unsupportedArtifactStores ? 'artifact_store_unqualified' : '')),
  };
}

function legacyPromptPurgeInventory(db) {
  ensurePromptPurgeSchema(db);
  const legacyTurns = _all(db, `SELECT id,session_id,source_message_id,prompt,deleted_at,erased_at
    FROM conversation_turns WHERE deleted_at IS NOT NULL OR erased_at IS NOT NULL`);
  const legacyAttempts = _all(db, `SELECT id,session_id,turn_id,source_message_id,deleted_at,erased_at
    FROM conversation_attempts WHERE deleted_at IS NOT NULL OR erased_at IS NOT NULL`);
  const families = new Map();
  const ambiguous = [];
  const addFamily = (itemType, row, fallbackTurnId = '') => {
    const alias = db.prepare(`SELECT source_message_id FROM conversation_item_sources
      WHERE session_id=? AND item_type=? AND item_id=? ORDER BY source_message_id LIMIT 1`)
      .get(row.session_id, itemType, row.id);
    let sourceMessageId = String(alias?.source_message_id || row.source_message_id || '').trim();
    if (!sourceMessageId && fallbackTurnId) {
      const turnAlias = db.prepare(`SELECT source_message_id FROM conversation_item_sources
        WHERE session_id=? AND item_type='turn' AND item_id=? ORDER BY source_message_id LIMIT 1`)
        .get(row.session_id, fallbackTurnId);
      sourceMessageId = String(turnAlias?.source_message_id || db.prepare(
        'SELECT source_message_id FROM conversation_turns WHERE id=? AND session_id=?',
      ).get(fallbackTurnId, row.session_id)?.source_message_id || '').trim();
    }
    if (!sourceMessageId) {
      ambiguous.push({ itemType, itemId: String(row.id), sessionId: String(row.session_id) });
      return;
    }
    const key = `${row.session_id}\0${sourceMessageId}`;
    if (!families.has(key)) {
      families.set(key, { sessionId: String(row.session_id), sourceMessageId });
    }
  };
  for (const row of legacyTurns) addFamily('turn', row);
  for (const row of legacyAttempts) addFamily('attempt', row, row.turn_id);

  const selectedIds = _ids([
    ...legacyTurns.map((row) => row.id),
    ...legacyAttempts.map((row) => row.id),
  ]);
  const legacyEvents = selectedIds.length ? Number(db.prepare(`SELECT COUNT(*) AS n FROM conversation_events
    WHERE event_type IN ('turn_deleted','turn_erased','attempt_deleted','attempt_erased')
      AND entity_id IN (${_placeholders(selectedIds.length)})`).get(...selectedIds)?.n || 0) : 0;
  const placeholders = legacyTurns.filter((row) => row.prompt === '[permanently erased]').length;
  const familyRows = Array.from(families.values())
    .sort((a, b) => `${a.sessionId}:${a.sourceMessageId}`.localeCompare(`${b.sessionId}:${b.sourceMessageId}`));
  const summary = {
    families: familyRows.length,
    legacyItems: legacyTurns.length + legacyAttempts.length,
    turns: legacyTurns.length,
    attempts: legacyAttempts.length,
    erasePlaceholders: placeholders,
    deletionEvents: legacyEvents,
    ambiguousItems: ambiguous.length,
  };
  const digest = crypto.createHash('sha256').update(JSON.stringify({ families: familyRows, summary })).digest('base64url');
  return { families: familyRows, ambiguous, summary, digest };
}

function _placeholders(count) {
  return Array.from({ length: count }, () => '?').join(',');
}

function _quotedIdentifier(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function _deleteEmbeddings(db, artifact) {
  if (!_tableExists(db, 'embedding_map')) return;
  const rows = _all(db, 'SELECT rowid FROM embedding_map WHERE CAST(entity_id AS TEXT)=?', String(artifact.id));
  const rowids = _ids(rows.map((row) => row.rowid));
  if (rowids.length) {
    const vectorTables = _all(db, `SELECT name FROM sqlite_master
      WHERE type='table' AND name LIKE 'embedding_vec_%'`);
    for (const table of vectorTables) {
      db.prepare(`DELETE FROM ${_quotedIdentifier(table.name)} WHERE rowid IN (${_placeholders(rowids.length)})`).run(...rowids);
    }
  }
  db.prepare('DELETE FROM embedding_map WHERE CAST(entity_id AS TEXT)=?').run(String(artifact.id));
}

function _deleteArtifact(db, artifact, ftsDeleteTrigger = false) {
  const store = String(artifact.store || '');
  if (!SUPPORTED_ARTIFACT_STORES.has(store)) {
    throw Object.assign(new Error(`Artifact store is not qualified for purge: ${store}`), {
      code: 'artifact_store_unqualified',
    });
  }
  if (store === 'memories' && _tableExists(db, 'memories')) {
    const row = db.prepare('SELECT rowid FROM memories WHERE CAST(id AS TEXT)=?').get(String(artifact.id));
    // The memories_fts_delete trigger removes the FTS row with the memories delete below; a
    // manual delete as well would double-delete in an external-content index.
    if (row && _tableExists(db, 'memories_fts') && !ftsDeleteTrigger) {
      db.prepare('DELETE FROM memories_fts WHERE rowid=?').run(row.rowid);
    }
    if (_tableExists(db, 'memory_index')) {
      db.prepare('DELETE FROM memory_index WHERE CAST(memory_id AS TEXT)=?').run(String(artifact.id));
    }
    _deleteEmbeddings(db, artifact);
    db.prepare('DELETE FROM memories WHERE CAST(id AS TEXT)=?').run(String(artifact.id));
  }
  if (store === 'knowledge' && _tableExists(db, 'knowledge')) {
    _deleteEmbeddings(db, artifact);
    // FK is ON: a successor pointer must not block the delete. Without this the
    // purge of a knowledge row another row supersedes throws
    // SQLITE_CONSTRAINT_FOREIGNKEY (the same statement memory-delete.js uses).
    // The column probe keeps partial fixtures (a knowledge table without the
    // knowledge-graph pointer) purgeable -- no pointer column, no successor to null.
    if (_tableHasColumn(db, 'knowledge', 'superseded_by')) {
      db.prepare('UPDATE knowledge SET superseded_by = NULL WHERE superseded_by = ?').run(String(artifact.id));
    }
    db.prepare('DELETE FROM knowledge WHERE CAST(id AS TEXT)=?').run(String(artifact.id));
  }
  if (['shadow_results', 'coding_agent_sessions', 'model_usage_ledger', 'agent_actions'].includes(store)
      && _tableExists(db, store)) {
    db.prepare(`DELETE FROM ${_quotedIdentifier(store)} WHERE CAST(id AS TEXT)=?`).run(String(artifact.id));
  }
}

function _rebuildModelTaskScores(db) {
  if (!_tableExists(db, 'model_task_scores') || !_tableExists(db, 'shadow_results')) return;
  db.prepare('DELETE FROM model_task_scores').run();
  db.prepare(`INSERT INTO model_task_scores (
    id,model,provider,task_type,total_evals,avg_score,win_count,strong_win_count,
    avg_latency_ms,score_7d,score_30d,trend,rollout_pct,last_eval_at,updated_at
  ) SELECT
    shadow_model || '::' || task_type,shadow_model,'unknown',task_type,COUNT(*),
    COALESCE(AVG(shadow_score),0),
    SUM(CASE WHEN shadow_score > primary_score THEN 1 ELSE 0 END),
    SUM(CASE WHEN shadow_score >= primary_score + 0.2 THEN 1 ELSE 0 END),
    COALESCE(AVG(shadow_latency_ms),0),
    AVG(CASE WHEN created_at >= datetime('now','-7 days') THEN shadow_score END),
    AVG(CASE WHEN created_at >= datetime('now','-30 days') THEN shadow_score END),
    NULL,0,MAX(evaluated_at),datetime('now')
    FROM shadow_results
    WHERE shadow_model IS NOT NULL AND shadow_model!='' AND evaluated_at IS NOT NULL
    GROUP BY shadow_model,task_type`).run();
}

function purgePromptFamily(db, closure, { expectedGenerations = {} } = {}) {
  ensurePromptPurgeSchema(db);
  if (!closure || closure.absent) return { absent: true, purged: 0, generations: {} };
  if (verifyPromptFamilyAbsent(db, closure).absent) {
    return {
      absent: true,
      purged: 0,
      generations: Object.fromEntries(_ids(closure.sessions || []).map((sessionId) => [sessionId, Number(
        db.prepare('SELECT content_generation FROM conversation_sessions WHERE id=?').get(sessionId)?.content_generation || 0,
      )])),
    };
  }
  const sessionIds = _ids(closure.sessions || []);
  const turnIds = _ids(closure.turns || []);
  const attemptIds = _ids(closure.attempts || []);
  const sourceIds = _ids(closure.sourceMessageIds || []);
  const transaction = db.transaction(() => {
    for (const sessionId of sessionIds) {
      const row = db.prepare('SELECT content_generation,purge_fenced FROM conversation_sessions WHERE id=?').get(sessionId);
      const current = Number(row?.content_generation || 0);
      const expected = Number(expectedGenerations[sessionId] ?? closure.generations?.[sessionId] ?? current);
      if (!current || !row?.purge_fenced || current !== expected + 1) {
        throw Object.assign(new Error('Conversation content generation changed'), { code: 'generation_changed' });
      }
    }
    require('@memda/shared/usage-purge').purgePromptUsage(db, { owner: 'memda', sessionIds, promptIds: sourceIds,
      contentGenerations: Object.fromEntries(sessionIds.map((id) => [id, Number(db.prepare('SELECT content_generation FROM conversation_sessions WHERE id=?').get(id)?.content_generation || 0)])) });
    if (sourceIds.length && _tableExists(db, 'chat_message_parts')) {
      db.prepare(`DELETE FROM chat_message_parts WHERE message_id IN (${_placeholders(sourceIds.length)})
        OR parent_message_id IN (${_placeholders(sourceIds.length)})`).run(...sourceIds, ...sourceIds);
    }
    if (turnIds.length && _tableExists(db, 'chat_message_parts')) {
      db.prepare(`DELETE FROM chat_message_parts WHERE turn_id IN (${_placeholders(turnIds.length)})`).run(...turnIds);
    }
    if (_tableExists(db, 'runtime_events')) {
      if (sourceIds.length && _tableHasColumn(db, 'runtime_events', 'message_id')) {
        db.prepare(`DELETE FROM runtime_events WHERE message_id IN (${_placeholders(sourceIds.length)})`).run(...sourceIds);
      }
      if (turnIds.length && _tableHasColumn(db, 'runtime_events', 'turn_id')) {
        db.prepare(`DELETE FROM runtime_events WHERE turn_id IN (${_placeholders(turnIds.length)})`).run(...turnIds);
      }
    }
    if (sourceIds.length && _tableExists(db, 'chat_messages')) {
      db.prepare(`DELETE FROM chat_messages WHERE id IN (${_placeholders(sourceIds.length)})`).run(...sourceIds);
    }
    if (sourceIds.length) db.prepare(`DELETE FROM conversation_item_sources WHERE source_message_id IN (${_placeholders(sourceIds.length)})`).run(...sourceIds);
    if (attemptIds.length) {
      db.prepare(`DELETE FROM conversation_context_snapshots WHERE attempt_id IN (${_placeholders(attemptIds.length)})`).run(...attemptIds);
      db.prepare(`DELETE FROM conversation_events WHERE entity_type='attempt' AND entity_id IN (${_placeholders(attemptIds.length)})`).run(...attemptIds);
      db.prepare(`DELETE FROM conversation_attempts WHERE id IN (${_placeholders(attemptIds.length)})`).run(...attemptIds);
    }
    if (turnIds.length) {
      db.prepare(`DELETE FROM conversation_context_snapshots WHERE turn_id IN (${_placeholders(turnIds.length)})`).run(...turnIds);
      db.prepare(`DELETE FROM conversation_events WHERE entity_type='turn' AND entity_id IN (${_placeholders(turnIds.length)})`).run(...turnIds);
      db.prepare(`DELETE FROM conversation_turns WHERE id IN (${_placeholders(turnIds.length)})`).run(...turnIds);
    }
    for (const sessionId of sessionIds) {
      db.prepare('DELETE FROM conversation_context_generations WHERE session_id=?').run(sessionId);
      db.prepare('DELETE FROM conversation_materializations WHERE session_id=?').run(sessionId);
      db.prepare(`WITH ranked AS (
        SELECT id, ROW_NUMBER() OVER (ORDER BY turn_seq,id) AS seq
        FROM conversation_turns WHERE session_id=?
      ) UPDATE conversation_turns SET turn_seq=(SELECT seq FROM ranked WHERE ranked.id=conversation_turns.id)
        WHERE session_id=?`).run(sessionId, sessionId);
    }
    // One sqlite_master check per purge, not per artifact.
    const ftsDeleteTrigger = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='memories_fts_delete'").get();
    for (const artifact of closure.artifacts || []) _deleteArtifact(db, artifact, ftsDeleteTrigger);
    if ((closure.artifacts || []).some((artifact) => artifact.store === 'shadow_results')) {
      _rebuildModelTaskScores(db);
    }
    for (const artifact of closure.artifacts || []) {
      db.prepare(`DELETE FROM conversation_artifact_provenance
        WHERE artifact_store=? AND artifact_type=? AND artifact_id=?`)
        .run(String(artifact.store), String(artifact.type), String(artifact.id));
    }
    if (turnIds.length) db.prepare(`DELETE FROM conversation_artifact_provenance
      WHERE origin_turn_id IN (${_placeholders(turnIds.length)})`).run(...turnIds);
    if (attemptIds.length) db.prepare(`DELETE FROM conversation_artifact_provenance
      WHERE origin_attempt_id IN (${_placeholders(attemptIds.length)})`).run(...attemptIds);
    if (sourceIds.length) db.prepare(`DELETE FROM conversation_artifact_provenance
      WHERE source_message_id IN (${_placeholders(sourceIds.length)})`).run(...sourceIds);
    if (turnIds.length) db.prepare(`DELETE FROM conversation_attachment_refs
      WHERE owner_turn_id IN (${_placeholders(turnIds.length)})`).run(...turnIds);
    if (attemptIds.length) db.prepare(`DELETE FROM conversation_attachment_refs
      WHERE owner_attempt_id IN (${_placeholders(attemptIds.length)})`).run(...attemptIds);
    if (sourceIds.length) db.prepare(`DELETE FROM conversation_attachment_refs
      WHERE source_message_id IN (${_placeholders(sourceIds.length)})`).run(...sourceIds);
  });
  db.pragma('secure_delete = ON');
  transaction();
  const generations = Object.fromEntries(sessionIds.map((sessionId) => [sessionId, Number(
    db.prepare('SELECT content_generation FROM conversation_sessions WHERE id=?').get(sessionId)?.content_generation || 0,
  )]));
  return { absent: false, purged: turnIds.length + attemptIds.length, generations };
}

function verifyPromptFamilyAbsent(db, closure) {
  const hits = {};
  const count = (table, column, ids) => ids.length && _tableHasColumn(db, table, column)
    ? Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IN (${_placeholders(ids.length)})`).get(...ids)?.n || 0)
    : 0;
  hits.turns = count('conversation_turns', 'id', _ids(closure.turns || []));
  hits.attempts = count('conversation_attempts', 'id', _ids(closure.attempts || []));
  hits.sources = count('conversation_item_sources', 'source_message_id', _ids(closure.sourceMessageIds || []));
  hits.chatMessages = count('chat_messages', 'id', _ids(closure.sourceMessageIds || []));
  hits.messagePartsByMessage = count('chat_message_parts', 'message_id', _ids(closure.sourceMessageIds || []));
  hits.messagePartsByParent = count('chat_message_parts', 'parent_message_id', _ids(closure.sourceMessageIds || []));
  hits.messagePartsByTurn = count('chat_message_parts', 'turn_id', _ids(closure.turns || []));
  hits.runtimeEventsByMessage = count('runtime_events', 'message_id', _ids(closure.sourceMessageIds || []));
  hits.runtimeEventsByTurn = count('runtime_events', 'turn_id', _ids(closure.turns || []));
  const usagePromptIds = _ids(closure.sourceMessageIds || []);
  hits.usageObservations = require('@memda/shared/usage-purge').countPromptUsage(db, { owner: 'memda', sessionIds: _ids(closure.sessions || []), promptIds: usagePromptIds });
  hits.artifacts = (closure.artifacts || []).reduce((n, artifact) => n + Number(db.prepare(`SELECT COUNT(*) AS c
    FROM conversation_artifact_provenance WHERE artifact_store=? AND artifact_type=? AND artifact_id=?`)
    .get(artifact.store, artifact.type, artifact.id)?.c || 0), 0);
  hits.artifactRows = (closure.artifacts || []).reduce((n, artifact) => {
    if (!SUPPORTED_ARTIFACT_STORES.has(String(artifact.store || ''))) return n + 1;
    if (!_tableExists(db, artifact.store)) return n;
    return n + Number(db.prepare(`SELECT COUNT(*) AS c FROM ${_quotedIdentifier(artifact.store)}
      WHERE CAST(id AS TEXT)=?`).get(String(artifact.id))?.c || 0);
  }, 0);
  const memoryIds = _ids((closure.artifacts || []).filter((item) => item.store === 'memories').map((item) => item.id));
  hits.memoryIndex = memoryIds.length && _tableExists(db, 'memory_index')
    ? Number(db.prepare(`SELECT COUNT(*) AS n FROM memory_index
      WHERE CAST(memory_id AS TEXT) IN (${_placeholders(memoryIds.length)})`).get(...memoryIds)?.n || 0) : 0;
  hits.embeddings = memoryIds.length && _tableExists(db, 'embedding_map')
    ? Number(db.prepare(`SELECT COUNT(*) AS n FROM embedding_map
      WHERE CAST(entity_id AS TEXT) IN (${_placeholders(memoryIds.length)})`).get(...memoryIds)?.n || 0) : 0;
  const ftsRowids = _ids((closure.artifacts || []).filter((item) => item.store === 'memories')
    .map((item) => item.storageRowid).filter(Boolean));
  hits.memoryFts = ftsRowids.length && _tableExists(db, 'memories_fts')
    ? Number(db.prepare(`SELECT COUNT(*) AS n FROM memories_fts
      WHERE rowid IN (${_placeholders(ftsRowids.length)})`).get(...ftsRowids)?.n || 0) : 0;
  return { absent: Object.values(hits).every((value) => value === 0), hits };
}

module.exports = {
  ensurePromptPurgeSchema,
  fencePromptFamily,
  legacyPromptPurgeInventory,
  promptPurgeReadiness,
  purgePromptFamily,
  rebuildArtifactProvenancePkArity,
  registerArtifactProvenance,
  releasePromptFamilyFence,
  resolvePromptFamilyClosure,
  verifyPromptFamilyAbsent,
};
