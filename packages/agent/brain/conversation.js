'use strict';

const crypto = require('crypto');
const { randomUUID: uuidv4 } = require('node:crypto');

const createConversationMaterializationModule = require('./conversation-materialization');

// Extracted from brain.js (slice 2).
// The Canonical Conversation Ledger domain (session/turn/attempt/materialization/
// prompt-purge topology). Byte-identical bodies to the original brain.js copy;
// getDb/_jsonString/_jsonValue/listBackups/runImmediateTransaction are injected
// via createConversationModule(deps) — no second db singleton.
function createConversationModule({ getDb, _jsonString, _jsonValue, listBackups, runImmediateTransaction }) {
// ── Canonical Conversation Ledger ──

const CONVERSATION_EVENT_CONTROL_KEYS = new Set([
  'generation', 'reason', 'token_count', 'through_turn_seq', 'materialized_turn_count',
  'materialized_attempt_count', 'materialized_event_count', 'status', 'turn_seq',
  'parent_turn_id', 'edit_of_turn_id', 'retry_of_turn_id', 'source_message_id',
  'origin_turn_id', 'turn_id', 'attempt_no', 'revert_event_id', 'affected_turn_ids',
  'source_message_ids', 'replicas', 'session_id', 'parent_session_id',
  'forked_from_turn_id', 'permanent',
]);

function _conversationEventControlPayload(value, depth = 0) {
  if (depth > 3 || value == null) return value == null ? null : undefined;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return value.slice(0, 240);
  if (Array.isArray(value)) {
    return value.slice(0, 500).map((item) => _conversationEventControlPayload(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (typeof value !== 'object') return undefined;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (!CONVERSATION_EVENT_CONTROL_KEYS.has(key)) continue;
    const safe = _conversationEventControlPayload(item, depth + 1);
    if (safe !== undefined) out[key] = safe;
  }
  return out;
}

const CONVERSATION_EVENT_INTEGER_COLUMNS = Object.freeze({
  generation: 'generation',
  token_count: 'token_count',
  through_turn_seq: 'through_turn_seq',
  materialized_turn_count: 'materialized_turn_count',
  materialized_attempt_count: 'materialized_attempt_count',
  materialized_event_count: 'materialized_event_count',
  turn_seq: 'turn_seq_ref',
  attempt_no: 'attempt_no',
});

const CONVERSATION_EVENT_TEXT_COLUMNS = Object.freeze({
  reason: 'reason',
  status: 'event_status',
  parent_turn_id: 'parent_turn_id',
  edit_of_turn_id: 'edit_of_turn_id',
  retry_of_turn_id: 'retry_of_turn_id',
  source_message_id: 'source_message_id',
  origin_turn_id: 'origin_turn_id',
  turn_id: 'turn_id_ref',
  revert_event_id: 'revert_event_id',
  parent_session_id: 'parent_session_id',
  forked_from_turn_id: 'forked_from_turn_id',
});

const CONVERSATION_EVENT_STORAGE_COLUMNS = Object.freeze([
  ...Object.values(CONVERSATION_EVENT_INTEGER_COLUMNS),
  ...Object.values(CONVERSATION_EVENT_TEXT_COLUMNS),
  'affected_turn_ids_json', 'source_message_ids_json', 'replicas_json', 'permanent',
]);

function _conversationEventIdArray(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 500).map((item) => String(item || '').slice(0, 240)).filter(Boolean);
}

function _conversationEventReplicas(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 500).map((replica) => ({
    session_id: String(replica?.session_id || '').slice(0, 240),
    source_message_ids: _conversationEventIdArray(replica?.source_message_ids),
  })).filter((replica) => replica.session_id);
}

function _conversationEventControlColumns(value) {
  const safe = _conversationEventControlPayload(value || {}) || {};
  const columns = {};
  for (const column of CONVERSATION_EVENT_STORAGE_COLUMNS) columns[column] = null;
  for (const [key, column] of Object.entries(CONVERSATION_EVENT_INTEGER_COLUMNS)) {
    const numeric = Number(safe[key]);
    columns[column] = safe[key] == null || !Number.isFinite(numeric) ? null : Math.trunc(numeric);
  }
  for (const [key, column] of Object.entries(CONVERSATION_EVENT_TEXT_COLUMNS)) {
    columns[column] = safe[key] == null ? null : String(safe[key]).slice(0, 240);
  }
  columns.affected_turn_ids_json = _jsonString(_conversationEventIdArray(safe.affected_turn_ids));
  columns.source_message_ids_json = _jsonString(_conversationEventIdArray(safe.source_message_ids));
  columns.replicas_json = _jsonString(_conversationEventReplicas(safe.replicas));
  columns.permanent = safe.permanent == null ? null : (safe.permanent ? 1 : 0);
  return columns;
}

function _conversationEventPayloadFromRow(row) {
  const payload = {};
  for (const [key, column] of Object.entries(CONVERSATION_EVENT_INTEGER_COLUMNS)) {
    if (row?.[column] != null) payload[key] = Number(row[column]);
  }
  for (const [key, column] of Object.entries(CONVERSATION_EVENT_TEXT_COLUMNS)) {
    if (row?.[column] != null && row[column] !== '') payload[key] = row[column];
  }
  for (const [key, column] of [
    ['affected_turn_ids', 'affected_turn_ids_json'],
    ['source_message_ids', 'source_message_ids_json'],
  ]) {
    const values = _conversationEventIdArray(_jsonValue(row?.[column], []));
    if (values.length) payload[key] = values;
  }
  const replicas = _conversationEventReplicas(_jsonValue(row?.replicas_json, []));
  if (replicas.length) payload.replicas = replicas;
  if (row?.permanent != null) payload.permanent = Boolean(row.permanent);
  return payload;
}

function _hydrateConversationEvent(row) {
  return row ? { ...row, payload: _conversationEventPayloadFromRow(row) } : row;
}

function _appendConversationEvent(d, { session_id, event_type, entity_type, entity_id, source_key, payload }) {
  const purgeState = d.prepare('SELECT purge_fenced FROM conversation_sessions WHERE id=?').get(session_id);
  if (purgeState?.purge_fenced) {
    throw Object.assign(new Error('Conversation is fenced for prompt purge'), {
      code: 'conversation_purge_fenced',
    });
  }
  if (source_key) {
    const existing = d.prepare(
      'SELECT * FROM conversation_events WHERE session_id = ? AND source_key = ?'
    ).get(session_id, source_key);
    if (existing) return _hydrateConversationEvent(existing);
  }
  const seq = d.prepare(
    'SELECT COALESCE(MAX(session_seq), 0) + 1 AS seq FROM conversation_events WHERE session_id = ?'
  ).get(session_id).seq;
  const row = {
    id: uuidv4(), session_id, session_seq: seq, event_type,
    entity_type: entity_type || null, entity_id: entity_id || null,
    source_key: source_key || null,
    ..._conversationEventControlColumns(payload),
  };
  d.prepare(`
    INSERT INTO conversation_events
      (id, session_id, session_seq, event_type, entity_type, entity_id, source_key,
       generation, token_count, through_turn_seq, materialized_turn_count,
       materialized_attempt_count, materialized_event_count, turn_seq_ref, attempt_no,
       reason, event_status, parent_turn_id, edit_of_turn_id, retry_of_turn_id,
       source_message_id, origin_turn_id, turn_id_ref, revert_event_id,
       parent_session_id, forked_from_turn_id, affected_turn_ids_json,
       source_message_ids_json, replicas_json, permanent)
    VALUES (@id, @session_id, @session_seq, @event_type, @entity_type, @entity_id, @source_key,
       @generation, @token_count, @through_turn_seq, @materialized_turn_count,
       @materialized_attempt_count, @materialized_event_count, @turn_seq_ref, @attempt_no,
       @reason, @event_status, @parent_turn_id, @edit_of_turn_id, @retry_of_turn_id,
       @source_message_id, @origin_turn_id, @turn_id_ref, @revert_event_id,
       @parent_session_id, @forked_from_turn_id, @affected_turn_ids_json,
       @source_message_ids_json, @replicas_json, @permanent)
  `).run(row);
  return _hydrateConversationEvent(row);
}

function _createConversationSession(d, { id, title, parent_session_id, forked_from_turn_id, fork_mode, worktree_path } = {}) {
  const session = {
    id: id || uuidv4(), title: title || '', parent_session_id: parent_session_id || null,
    forked_from_turn_id: forked_from_turn_id || null, fork_mode: fork_mode || 'conversation_only',
    worktree_path: worktree_path || null, context_generation: 1,
  };
  d.prepare(`
    INSERT INTO conversation_sessions
      (id, title, parent_session_id, forked_from_turn_id, fork_mode, worktree_path, context_generation)
    VALUES (@id, @title, @parent_session_id, @forked_from_turn_id, @fork_mode, @worktree_path, @context_generation)
  `).run(session);
  d.prepare(`INSERT INTO conversation_context_generations
    (id, session_id, generation, reason, summary, token_count)
    VALUES (?, ?, 1, 'initial', '', 0)`
  ).run(`context-generation:${session.id}:1`, session.id);
  _appendConversationEvent(d, {
    session_id: session.id, event_type: parent_session_id ? 'session_forked' : 'session_created',
    entity_type: 'session', entity_id: session.id,
    payload: { parent_session_id: session.parent_session_id, forked_from_turn_id: session.forked_from_turn_id },
  });
  return { ...session };
}

function createConversationSession(args = {}) {
  const d = getDb();
  return runImmediateTransaction(d, () => _createConversationSession(d, args));
}

function _conversationSourcePayloadHash(role, text, parentSourceMessageId) {
  return crypto.createHash('sha256').update(JSON.stringify({
    role: String(role || ''),
    text: String(text ?? ''),
    parent: String(parentSourceMessageId || ''),
  })).digest('hex');
}

function _insertCanonicalSourceAlias(d, {
  sessionId, sourceMessageId, itemType, itemId, sourceRole,
  sourceOrdinal, payloadHash,
}) {
  if (!sourceMessageId) return;
  d.prepare(`INSERT INTO conversation_item_sources
    (session_id, source_message_id, item_type, item_id, source_role, source_ordinal, payload_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(sessionId, String(sourceMessageId), itemType, itemId, sourceRole,
    Number(sourceOrdinal), String(payloadHash || ''));
}

function _appendConversationTurn(d, { id, session_id, prompt, attachments, source_key, source_message_id,
  parent_turn_id, edit_of_turn_id, retry_of_turn_id, origin_turn_id,
  source_role, source_ordinal, source_payload_hash } = {}) {
  if (!session_id || prompt == null) throw new Error('Conversation turn requires session_id and prompt');
  const effectiveSourceKey = source_key || (source_message_id ? `chat-message:${source_message_id}` : null);
  const existing = effectiveSourceKey && d.prepare(
    `SELECT t.* FROM conversation_events e JOIN conversation_turns t ON t.id = e.entity_id
     WHERE e.session_id = ? AND e.source_key = ?`
  ).get(session_id, effectiveSourceKey);
  if (existing) return { ...existing, attachments: [] };
  for (const [field, referenceId] of [
    ['edit_of_turn_id', edit_of_turn_id],
    ['retry_of_turn_id', retry_of_turn_id],
  ]) {
    if (!referenceId) continue;
    const referenced = d.prepare('SELECT session_id FROM conversation_turns WHERE id = ?').get(referenceId);
    if (!referenced || referenced.session_id !== session_id) {
      throw new Error(`${field} must reference a turn in the same conversation session`);
    }
  }
  let resolvedParent = parent_turn_id;
  if (resolvedParent === undefined) {
    resolvedParent = d.prepare(
      'SELECT id FROM conversation_turns WHERE session_id = ? ORDER BY turn_seq DESC LIMIT 1'
    ).get(session_id)?.id || null;
  }
  const turn = {
    id: id || uuidv4(), session_id,
    turn_seq: d.prepare('SELECT COALESCE(MAX(turn_seq), 0) + 1 AS seq FROM conversation_turns WHERE session_id = ?').get(session_id).seq,
    prompt: String(prompt),
    parent_turn_id: resolvedParent || null,
    edit_of_turn_id: edit_of_turn_id || null,
    retry_of_turn_id: retry_of_turn_id || null,
    source_message_id: source_message_id || null, origin_turn_id: origin_turn_id || null,
  };
  d.prepare(`INSERT INTO conversation_turns
    (id, session_id, turn_seq, prompt, parent_turn_id, edit_of_turn_id,
     retry_of_turn_id, source_message_id, origin_turn_id)
    VALUES (@id, @session_id, @turn_seq, @prompt, @parent_turn_id, @edit_of_turn_id,
            @retry_of_turn_id, @source_message_id, @origin_turn_id)`).run(turn);
  if (turn.source_message_id) {
    _insertCanonicalSourceAlias(d, {
      sessionId: session_id,
      sourceMessageId: turn.source_message_id,
      itemType: 'turn',
      itemId: turn.id,
      sourceRole: source_role || 'user',
      sourceOrdinal: source_ordinal ?? ((Number(turn.turn_seq) - 1) * 1000000),
      payloadHash: source_payload_hash || '',
    });
  }
  _appendConversationEvent(d, {
    session_id, event_type: 'turn_appended', entity_type: 'turn', entity_id: turn.id,
    source_key: effectiveSourceKey,
    payload: { turn_seq: turn.turn_seq, parent_turn_id: turn.parent_turn_id,
      edit_of_turn_id: turn.edit_of_turn_id, retry_of_turn_id: turn.retry_of_turn_id,
      source_message_id: turn.source_message_id, origin_turn_id: turn.origin_turn_id },
  });
  return { ...turn, attachments: [] };
}

function appendConversationTurn(args = {}) {
  const d = getDb();
  return runImmediateTransaction(d, () => _appendConversationTurn(d, args));
}

function _appendRunAttempt(d, { id, session_id, turn_id, status, provider, model_id, response,
  context_messages, token_count, context_window, context_window_source, context_generation, source_key, source_message_id,
  head_uuid, active_path_leaf_count, created_at, completed_at, token_source, model_registry_id,
  origin_attempt_id, source_role, source_ordinal, source_payload_hash,
  context_state_present = false } = {}) {
  if (!session_id || !turn_id) throw new Error('Run attempt requires session_id and turn_id');
  const turn = d.prepare('SELECT id FROM conversation_turns WHERE id = ? AND session_id = ?').get(turn_id, session_id);
  if (!turn) throw new Error('Run attempt turn not found');
    const effectiveSourceKey = source_key || (source_message_id ? `chat-message:${source_message_id}` : null);
    const existing = effectiveSourceKey && d.prepare(
      `SELECT a.* FROM conversation_events e JOIN conversation_attempts a ON a.id = e.entity_id
       WHERE e.session_id = ? AND e.source_key = ? AND e.entity_type = 'attempt'`
    ).get(session_id, effectiveSourceKey);
    if (existing) return existing;
    const attemptId = id || uuidv4();
    const attemptNo = d.prepare(
      'SELECT COALESCE(MAX(attempt_no), 0) + 1 AS n FROM conversation_attempts WHERE turn_id = ?'
    ).get(turn_id).n;
    let snapshotId = null;
    // A live chat turn passes context_window
    // (+ context_window_source) with NEITHER context_messages NOR
    // context_state_present set — the old condition silently dropped both
    // columns for every real chat run-attempt append. A present
    // context_window is its own signal that a snapshot row is worth
    // recording, even with no message content to snapshot.
    if (Array.isArray(context_messages) || context_state_present === true || context_window != null) {
      snapshotId = uuidv4();
      // messages_json is NOT NULL with no default (migration 34's original table
      // shape — see createTables()); it is deliberately never populated with real
      // content (storage minimization), so this is always the same '[]' placeholder,
      // never derived from context_messages.
      d.prepare(`INSERT INTO conversation_context_snapshots
        (id, session_id, turn_id, attempt_id, messages_json, token_count, context_window, context_window_source, context_generation,
         head_uuid, active_path_leaf_count, token_source, model_registry_id)
        VALUES (?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(snapshotId, session_id, turn_id, attemptId,
        token_count ?? null, context_window ?? null, context_window_source ?? null, context_generation || 1,
        head_uuid || null, active_path_leaf_count ?? (Array.isArray(context_messages) ? context_messages.length : null),
        token_source || null, model_registry_id || null);
    }
    const nowSql = new Date().toISOString().replace('T', ' ').replace('Z', '');
    const attempt = {
      id: attemptId, session_id, turn_id, attempt_no: attemptNo, status: status || 'running',
      provider: provider || null, model_id: model_id || null, response: response ?? null,
      context_snapshot_id: snapshotId,
      source_message_id: source_message_id || null,
      origin_attempt_id: origin_attempt_id || null,
      created_at: created_at || nowSql,
      completed_at: completed_at || (['completed', 'failed', 'cancelled', 'interrupted'].includes(status) ? new Date().toISOString() : null),
    };
    d.prepare(`INSERT INTO conversation_attempts
      (id, session_id, turn_id, attempt_no, status, provider, model_id, response, context_snapshot_id,
       completed_at, source_message_id, created_at, origin_attempt_id)
      VALUES (@id, @session_id, @turn_id, @attempt_no, @status, @provider, @model_id, @response,
              @context_snapshot_id, @completed_at, @source_message_id, @created_at, @origin_attempt_id)`).run(attempt);
    if (attempt.source_message_id) {
      const owner = d.prepare(
        'SELECT source_message_id, turn_seq FROM conversation_turns WHERE id = ? AND session_id = ?'
      ).get(turn_id, session_id);
      _insertCanonicalSourceAlias(d, {
        sessionId: session_id,
        sourceMessageId: attempt.source_message_id,
        itemType: 'attempt',
        itemId: attempt.id,
        sourceRole: source_role || 'assistant',
        sourceOrdinal: source_ordinal
          ?? ((Number(owner?.turn_seq || 1) - 1) * 1000000 + Number(attempt.attempt_no)),
        payloadHash: source_payload_hash || '',
      });
    }
    _appendConversationEvent(d, {
      session_id, event_type: 'attempt_appended', entity_type: 'attempt', entity_id: attempt.id,
      source_key: effectiveSourceKey,
      payload: { turn_id, attempt_no: attemptNo, status: attempt.status,
        source_message_id: attempt.source_message_id },
    });
    return attempt;
}

function appendRunAttempt(args = {}) {
  const d = getDb();
  return runImmediateTransaction(d, () => _appendRunAttempt(d, args));
}

function getContextSnapshot(id) {
  const row = getDb().prepare('SELECT * FROM conversation_context_snapshots WHERE id = ?').get(id);
  return row ? { ...row, messages: [], provider_request_ref: null } : null;
}

  const {
    _conversationItemAliases,
    _conversationMaterializationError,
    _validatedConversationMaterialization,
    getConversationMaterialization,
    resolveConversationItemBySourceMessage,
  } = createConversationMaterializationModule({
    getDb,
  });

function materializeConversationTranscript(input) {
  const normalized = _validatedConversationMaterialization(input);
  const d = getDb();
  return runImmediateTransaction(d, () => {
    const { sessionId, source, turns } = normalized;
    const existingSession = d.prepare('SELECT * FROM conversation_sessions WHERE id = ?').get(sessionId);
    const priorCoverage = d.prepare(
      'SELECT * FROM conversation_materializations WHERE session_id = ?'
    ).get(sessionId);
    if (!existingSession) {
      _createConversationSession(d, { id: sessionId, title: normalized.title || 'Imported conversation' });
    }

    const desiredAliases = new Map();
    for (const turn of turns) {
      for (const entry of turn.source_aliases) desiredAliases.set(entry.source_message_id, { itemType: 'turn', item: turn, entry });
      for (const attempt of turn.attempts) {
        for (const entry of attempt.source_aliases) {
          desiredAliases.set(entry.source_message_id, { itemType: 'attempt', item: attempt, turn, entry });
        }
      }
    }

    const existingAliasRows = d.prepare(
      'SELECT * FROM conversation_item_sources WHERE session_id = ?'
    ).all(sessionId);
    for (const row of existingAliasRows) {
      const desired = desiredAliases.get(String(row.source_message_id));
      if (!desired) {
        throw _conversationMaterializationError(
          'canonical_source_incomplete', `Source envelope omits existing identity ${row.source_message_id}`,
        );
      }
      if (desired.itemType !== row.item_type
        || (row.payload_hash && desired.entry.payload_hash !== row.payload_hash)) {
        throw _conversationMaterializationError(
          'canonical_source_identity_conflict', `Source identity ${row.source_message_id} changed payload or type`,
        );
      }
    }

    const existingTurns = d.prepare(
      'SELECT * FROM conversation_turns WHERE session_id = ? ORDER BY turn_seq'
    ).all(sessionId);
    for (const row of existingTurns) {
      if (!row.source_message_id) {
        throw _conversationMaterializationError(
          'canonical_source_incomplete', `Existing turn ${row.id} has no durable source identity`,
        );
      }
      const desired = desiredAliases.get(String(row.source_message_id));
      if (!desired || desired.itemType !== 'turn' || desired.item.prompt !== row.prompt) {
        throw _conversationMaterializationError(
          'canonical_source_identity_conflict', `Existing turn source ${row.source_message_id} conflicts with CTM history`,
        );
      }
    }
    const existingAttempts = d.prepare(
      'SELECT * FROM conversation_attempts WHERE session_id = ? ORDER BY turn_id, attempt_no'
    ).all(sessionId);
    for (const row of existingAttempts) {
      if (!row.source_message_id) {
        throw _conversationMaterializationError(
          'canonical_source_incomplete', `Existing attempt ${row.id} has no durable source identity`,
        );
      }
      const desired = desiredAliases.get(String(row.source_message_id));
      if (!desired || desired.itemType !== 'attempt'
        || String(desired.item.response ?? '') !== String(row.response ?? '')) {
        throw _conversationMaterializationError(
          'canonical_source_identity_conflict', `Existing attempt source ${row.source_message_id} conflicts with CTM history`,
        );
      }
    }

    let changed = !existingSession;
    const turnIdBySource = new Map();
    const insertAlias = d.prepare(`INSERT INTO conversation_item_sources
      (session_id, source_message_id, item_type, item_id, source_role, source_ordinal, payload_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, source_message_id) DO NOTHING`);
    const findExistingItem = (itemType, item) => {
      const ids = new Set();
      for (const entry of item.source_aliases) {
        const row = d.prepare(`SELECT item_type, item_id FROM conversation_item_sources
          WHERE session_id = ? AND source_message_id = ?`).get(sessionId, entry.source_message_id);
        if (row) {
          if (row.item_type !== itemType) {
            throw _conversationMaterializationError(
              'canonical_source_identity_conflict', `Source identity ${entry.source_message_id} changed item type`,
            );
          }
          ids.add(row.item_id);
        }
      }
      const table = itemType === 'turn' ? 'conversation_turns' : 'conversation_attempts';
      const primary = d.prepare(`SELECT id FROM ${table}
        WHERE session_id = ? AND source_message_id = ?`).get(sessionId, item.source_message_id);
      if (primary) ids.add(primary.id);
      if (ids.size > 1) {
        throw _conversationMaterializationError(
          'canonical_source_identity_conflict', `Aliases for ${item.source_message_id} resolve to multiple items`,
        );
      }
      return ids.size ? Array.from(ids)[0] : null;
    };

    for (const turn of turns) {
      let turnId = findExistingItem('turn', turn);
      if (!turnId) {
        const primaryAlias = turn.source_aliases.find(
          (entry) => entry.source_message_id === turn.source_message_id
        );
        const appended = _appendConversationTurn(d, {
          session_id: sessionId,
          prompt: turn.prompt,
          attachments: turn.attachments,
          parent_turn_id: null,
          source_message_id: turn.source_message_id,
          source_role: primaryAlias?.source_role,
          source_ordinal: primaryAlias?.source_ordinal,
          source_payload_hash: primaryAlias?.payload_hash,
        });
        turnId = appended.id;
        changed = true;
      }
      turnIdBySource.set(turn.source_message_id, turnId);
      for (const entry of turn.source_aliases) {
        const result = insertAlias.run(
          sessionId, entry.source_message_id, 'turn', turnId,
          entry.source_role, entry.source_ordinal, entry.payload_hash,
        );
        if (result.changes) changed = true;
        if (!result.changes) {
          const upgraded = d.prepare(`UPDATE conversation_item_sources
            SET source_role = ?, source_ordinal = ?, payload_hash = ?
            WHERE session_id = ? AND source_message_id = ? AND item_type = ? AND item_id = ?
              AND (payload_hash = '' OR payload_hash = ?)
              AND (source_role <> ? OR source_ordinal <> ? OR payload_hash <> ?)`).run(
            entry.source_role, entry.source_ordinal, entry.payload_hash,
            sessionId, entry.source_message_id, 'turn', turnId, entry.payload_hash,
            entry.source_role, entry.source_ordinal, entry.payload_hash,
          );
          if (upgraded.changes) changed = true;
        }
      }
    }

    for (const turn of turns) {
      const turnId = turnIdBySource.get(turn.source_message_id);
      for (const attempt of turn.attempts) {
        let attemptId = findExistingItem('attempt', attempt);
        if (!attemptId) {
          const primaryAlias = attempt.source_aliases.find(
            (entry) => entry.source_message_id === attempt.source_message_id
          );
          const appended = _appendRunAttempt(d, {
            session_id: sessionId,
            turn_id: turnId,
            status: attempt.status,
            provider: attempt.provider,
            model_id: attempt.model_id,
            response: attempt.response,
            source_message_id: attempt.source_message_id,
            source_role: primaryAlias?.source_role,
            source_ordinal: primaryAlias?.source_ordinal,
            source_payload_hash: primaryAlias?.payload_hash,
            created_at: attempt.created_at,
            completed_at: attempt.completed_at,
          });
          attemptId = appended.id;
          changed = true;
        } else {
          const existing = d.prepare(
            'SELECT turn_id FROM conversation_attempts WHERE id = ? AND session_id = ?'
          ).get(attemptId, sessionId);
          if (!existing || existing.turn_id !== turnId) {
            throw _conversationMaterializationError(
              'canonical_source_identity_conflict', `Attempt ${attempt.source_message_id} changed owning turn`,
            );
          }
        }
        for (const entry of attempt.source_aliases) {
          const result = insertAlias.run(
            sessionId, entry.source_message_id, 'attempt', attemptId,
            entry.source_role, entry.source_ordinal, entry.payload_hash,
          );
          if (result.changes) changed = true;
          if (!result.changes) {
            const upgraded = d.prepare(`UPDATE conversation_item_sources
              SET source_role = ?, source_ordinal = ?, payload_hash = ?
              WHERE session_id = ? AND source_message_id = ? AND item_type = ? AND item_id = ?
                AND (payload_hash = '' OR payload_hash = ?)
                AND (source_role <> ? OR source_ordinal <> ? OR payload_hash <> ?)`).run(
              entry.source_role, entry.source_ordinal, entry.payload_hash,
              sessionId, entry.source_message_id, 'attempt', attemptId, entry.payload_hash,
              entry.source_role, entry.source_ordinal, entry.payload_hash,
            );
            if (upgraded.changes) changed = true;
          }
        }
      }
    }

    const desiredTurnIds = turns.map((turn) => turnIdBySource.get(turn.source_message_id));
    const currentTurnIds = d.prepare(
      'SELECT id FROM conversation_turns WHERE session_id = ? ORDER BY turn_seq'
    ).all(sessionId).map((row) => row.id);
    if (currentTurnIds.length !== desiredTurnIds.length
      || currentTurnIds.some((id, index) => id !== desiredTurnIds[index])) {
      d.prepare('UPDATE conversation_turns SET turn_seq = -turn_seq WHERE session_id = ?').run(sessionId);
      desiredTurnIds.forEach((id, index) => {
        d.prepare('UPDATE conversation_turns SET turn_seq = ? WHERE id = ? AND session_id = ?')
          .run(index + 1, id, sessionId);
      });
      changed = true;
    }
    for (const turn of turns) {
      const turnId = turnIdBySource.get(turn.source_message_id);
      const parentId = turn.parent_source_message_id
        ? turnIdBySource.get(turn.parent_source_message_id) : null;
      const row = d.prepare('SELECT parent_turn_id FROM conversation_turns WHERE id = ?').get(turnId);
      if ((row?.parent_turn_id || null) !== (parentId || null)) {
        d.prepare('UPDATE conversation_turns SET parent_turn_id = ? WHERE id = ?').run(parentId || null, turnId);
        changed = true;
      }
      const desiredAttemptIds = turn.attempts.map((attempt) => {
        const resolved = resolveConversationItemBySourceMessage(sessionId, attempt.source_message_id);
        return resolved?.item_id;
      });
      const currentAttemptIds = d.prepare(
        'SELECT id FROM conversation_attempts WHERE turn_id = ? ORDER BY attempt_no'
      ).all(turnId).map((attempt) => attempt.id);
      if (currentAttemptIds.length !== desiredAttemptIds.length
        || currentAttemptIds.some((id, index) => id !== desiredAttemptIds[index])) {
        d.prepare('UPDATE conversation_attempts SET attempt_no = -attempt_no WHERE turn_id = ?').run(turnId);
        desiredAttemptIds.forEach((id, index) => {
          d.prepare('UPDATE conversation_attempts SET attempt_no = ? WHERE id = ? AND turn_id = ?')
            .run(index + 1, id, turnId);
        });
        changed = true;
      }
    }

    d.prepare(`INSERT INTO conversation_materializations
      (session_id, source_kind, source_schema_version, source_projection_epoch,
       source_identity_digest, source_row_count, source_prompt_count, status, last_error_code,
       materialized_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'complete', '', datetime('now'), datetime('now'))
      ON CONFLICT(session_id) DO UPDATE SET
        source_kind=excluded.source_kind,
        source_schema_version=excluded.source_schema_version,
        source_projection_epoch=excluded.source_projection_epoch,
        source_identity_digest=excluded.source_identity_digest,
        source_row_count=excluded.source_row_count,
        source_prompt_count=excluded.source_prompt_count,
        status='complete', last_error_code='', updated_at=datetime('now')`)
      .run(sessionId, source.kind, Number(source.schema_version || 1),
        Number(source.projection_epoch || 1), String(source.identity_digest),
        Number(source.row_count), Number(source.prompt_count));
    const coverage = d.prepare('SELECT * FROM conversation_materializations WHERE session_id = ?').get(sessionId);
    return {
      session_id: sessionId,
      created: !existingSession,
      replayed: !changed && priorCoverage?.source_identity_digest === source.identity_digest,
      turn_count: turns.length,
      attempt_count: turns.reduce((count, turn) => count + turn.attempts.length, 0),
      coverage: {
        status: coverage.status,
        source_kind: coverage.source_kind,
        source_projection_epoch: coverage.source_projection_epoch,
        source_identity_digest: coverage.source_identity_digest,
        source_row_count: coverage.source_row_count,
        source_prompt_count: coverage.source_prompt_count,
      },
    };
  });
}

function _attachConversationVersionGroups(turns) {
  const byId = new Map(turns.map((turn) => [turn.id, turn]));
  const familyByTurn = new Map();
  const resolveFamilyId = (turn) => {
    if (familyByTurn.has(turn.id)) return familyByTurn.get(turn.id);
    let cursor = turn;
    const visited = new Set();
    while (cursor?.edit_of_turn_id && !visited.has(cursor.id)) {
      visited.add(cursor.id);
      const previous = byId.get(cursor.edit_of_turn_id);
      if (!previous) break;
      cursor = previous;
    }
    const familyId = cursor?.id || turn.id;
    for (const id of visited) familyByTurn.set(id, familyId);
    familyByTurn.set(turn.id, familyId);
    return familyId;
  };
  const groups = new Map();
  for (const turn of turns) {
    const familyId = resolveFamilyId(turn);
    if (!groups.has(familyId)) groups.set(familyId, []);
    groups.get(familyId).push(turn);
  }
  return turns.map((turn) => ({
    ...turn,
    versions: (groups.get(resolveFamilyId(turn)) || [turn]).map((version) => ({ ...version })),
  }));
}

function getConversationProjection(session_id, { include_deleted = false } = {}) {
  const d = getDb();
  const session = d.prepare('SELECT * FROM conversation_sessions WHERE id = ?').get(session_id);
  if (!session) return null;
  const deletedClause = include_deleted ? '' : ' AND deleted_at IS NULL';
  const turns = _attachConversationVersionGroups(d.prepare(
    `SELECT * FROM conversation_turns WHERE session_id = ?${deletedClause} ORDER BY turn_seq`
  ).all(session_id).map((turn) => ({
    ...turn,
    attachments: [],
    source_message_ids: _conversationItemAliases(d, session_id, 'turn', turn.id, turn.source_message_id),
    deleted: !!turn.deleted_at,
    erased: !!turn.erased_at,
    attempts: d.prepare(
      `SELECT * FROM conversation_attempts WHERE turn_id = ?${deletedClause} ORDER BY attempt_no`
    ).all(turn.id).map((attempt) => ({
      ...attempt,
      error: null,
      source_message_ids: _conversationItemAliases(
        d, session_id, 'attempt', attempt.id, attempt.source_message_id,
      ),
      deleted: !!attempt.deleted_at,
      erased: !!attempt.erased_at,
    })),
  })));
  const lastEventSeq = d.prepare(
    'SELECT COALESCE(MAX(session_seq), 0) AS seq FROM conversation_events WHERE session_id = ?'
  ).get(session_id).seq;
  return {
    session,
    turns,
    metadata: {
      projection_version: 1,
      through_session_seq: lastEventSeq,
      stream_last_seq: lastEventSeq,
    },
  };
}

function forkConversationSession({ source_session_id, through_turn_id, replacement_prompt,
  replacement_source_message_id, title, fork_mode, worktree_path } = {}) {
  const d = getDb();
  return runImmediateTransaction(d, () => {
    const source = d.prepare('SELECT * FROM conversation_sessions WHERE id = ?').get(source_session_id);
    const boundary = d.prepare(
      `SELECT * FROM conversation_turns
       WHERE id = ? AND session_id = ? AND deleted_at IS NULL AND erased_at IS NULL`
    ).get(through_turn_id, source_session_id);
    if (!source || !boundary) throw new Error('Fork source session or turn not found');
    const child = _createConversationSession(d, {
      title: title || source.title, parent_session_id: source_session_id,
      forked_from_turn_id: through_turn_id, fork_mode: fork_mode || 'conversation_only', worktree_path,
    });
    const sourceTurns = d.prepare(
      `SELECT * FROM conversation_turns
       WHERE session_id = ? AND turn_seq <= ? AND deleted_at IS NULL AND erased_at IS NULL
       ORDER BY turn_seq`
    ).all(source_session_id, boundary.turn_seq);
    let childParentTurnId = null;
    for (const sourceTurn of sourceTurns) {
      const isBoundary = sourceTurn.id === through_turn_id;
      const isReplacement = isBoundary && replacement_prompt != null;
      const turn = _appendConversationTurn(d, {
        session_id: child.id,
        prompt: isReplacement ? replacement_prompt : sourceTurn.prompt,
        attachments: [],
        parent_turn_id: childParentTurnId,
        source_message_id: isReplacement ? replacement_source_message_id : sourceTurn.source_message_id,
        origin_turn_id: isReplacement ? null : (sourceTurn.origin_turn_id || sourceTurn.id),
      });
      childParentTurnId = turn.id;
      if (isReplacement) continue;
      const attempts = d.prepare(
        'SELECT * FROM conversation_attempts WHERE turn_id = ? AND deleted_at IS NULL ORDER BY attempt_no'
      ).all(sourceTurn.id);
      for (const attempt of attempts) {
        const snapshot = attempt.context_snapshot_id
          ? d.prepare('SELECT * FROM conversation_context_snapshots WHERE id = ?').get(attempt.context_snapshot_id)
          : null;
        _appendRunAttempt(d, {
          session_id: child.id, turn_id: turn.id, status: attempt.status,
          provider: attempt.provider, model_id: attempt.model_id, response: attempt.response,
          source_message_id: attempt.source_message_id,
          token_count: snapshot?.token_count, context_window: snapshot?.context_window,
          context_window_source: snapshot?.context_window_source,
          context_generation: snapshot?.context_generation,
          token_source: snapshot?.token_source, model_registry_id: snapshot?.model_registry_id,
          head_uuid: snapshot?.head_uuid,
          active_path_leaf_count: snapshot?.active_path_leaf_count,
          context_state_present: Boolean(snapshot),
          created_at: attempt.created_at, completed_at: attempt.completed_at,
          origin_attempt_id: attempt.origin_attempt_id || attempt.id,
        });
      }
    }
    const materializedAt = new Date().toISOString().replace('T', ' ').replace('Z', '');
    d.prepare('UPDATE conversation_sessions SET created_at = ?, updated_at = ? WHERE id = ?')
      .run(materializedAt, materializedAt, child.id);
    const materializedCounts = d.prepare(`SELECT
      (SELECT COUNT(*) FROM conversation_turns WHERE session_id = ?) AS turn_count,
      (SELECT COUNT(*) FROM conversation_attempts WHERE session_id = ?) AS attempt_count,
      (SELECT COUNT(*) FROM conversation_events WHERE session_id = ?) AS event_count`
    ).get(child.id, child.id, child.id);
    const forkEvent = d.prepare(`SELECT id FROM conversation_events
      WHERE session_id = ? AND event_type = 'session_forked' ORDER BY session_seq LIMIT 1`).get(child.id);
    d.prepare(`UPDATE conversation_events SET
      materialized_turn_count = ?, materialized_attempt_count = ?, materialized_event_count = ?
      WHERE id = ?`).run(materializedCounts.turn_count, materializedCounts.attempt_count,
      materializedCounts.event_count, forkEvent.id);
    return { ...child, created_at: materializedAt, updated_at: materializedAt };
  });
}

function _setConversationDeletion({ session_id, item_type, item_id, deleted }) {
  const tables = { turn: 'conversation_turns', attempt: 'conversation_attempts' };
  const table = tables[item_type];
  if (!table) throw new Error('Conversation item_type must be turn or attempt');
  const d = getDb();
  return runImmediateTransaction(d, () => {
    const item = d.prepare(`SELECT deleted_at, erased_at FROM ${table} WHERE id = ? AND session_id = ?`).get(item_id, session_id);
    if (!item) throw new Error('Conversation item not found');
    if (!deleted && item.erased_at) throw new Error('Permanently erased conversation items cannot be restored');
    if (Boolean(item.deleted_at) === Boolean(deleted)) {
      return { id: item_id, deleted, changed: false };
    }
    const result = d.prepare(
      `UPDATE ${table} SET deleted_at = ${deleted ? "datetime('now')" : 'NULL'} WHERE id = ? AND session_id = ?`
    ).run(item_id, session_id);
    if (!result.changes) throw new Error('Conversation item not found');
    _appendConversationEvent(d, {
      session_id, event_type: deleted ? `${item_type}_deleted` : `${item_type}_restored`,
      entity_type: item_type, entity_id: item_id,
    });
    return { id: item_id, deleted, changed: true };
  });
}

function deleteConversationItem(args) { return _setConversationDeletion({ ...args, deleted: true }); }
function restoreConversationItem(args) { return _setConversationDeletion({ ...args, deleted: false }); }

function listConversationTombstonedSourceMessageIds(session_id) {
  if (!session_id) return [];
  const d = getDb();
  const turns = d.prepare(
    'SELECT id, source_message_id, deleted_at FROM conversation_turns WHERE session_id = ?'
  ).all(session_id);
  const hiddenTurns = new Set();
  for (const turn of turns) {
    if (turn.deleted_at) hiddenTurns.add(turn.id);
  }
  const hidden = new Set();
  for (const turn of turns) {
    if (hiddenTurns.has(turn.id)) {
      for (const sourceId of _conversationItemAliases(
        d, session_id, 'turn', turn.id, turn.source_message_id,
      )) hidden.add(sourceId);
    }
  }
  const attempts = d.prepare(
    'SELECT id, turn_id, source_message_id, deleted_at FROM conversation_attempts WHERE session_id = ?'
  ).all(session_id);
  for (const attempt of attempts) {
    if (attempt.deleted_at || hiddenTurns.has(attempt.turn_id)) {
      for (const sourceId of _conversationItemAliases(
        d, session_id, 'attempt', attempt.id, attempt.source_message_id,
      )) hidden.add(sourceId);
    }
  }
  return Array.from(hidden);
}

function resolveConversationTurnBySourceMessage(session_id, source_message_id) {
  if (!session_id || !source_message_id) return null;
  const d = getDb();
  const resolved = resolveConversationItemBySourceMessage(session_id, source_message_id);
  if (resolved?.turn_id) {
    const turn = d.prepare('SELECT * FROM conversation_turns WHERE id = ? AND session_id = ?')
      .get(resolved.turn_id, session_id);
    if (turn) return turn;
  }
  return d.prepare(`SELECT * FROM conversation_turns
    WHERE session_id = ? AND source_message_id = ?`).get(session_id, source_message_id)
    || d.prepare(`SELECT t.* FROM conversation_attempts a
      JOIN conversation_turns t ON t.id = a.turn_id
      WHERE a.session_id = ? AND a.source_message_id = ?`).get(session_id, source_message_id)
    || d.prepare(`
      SELECT t.* FROM conversation_events e
      JOIN conversation_turns t ON t.id = CASE WHEN e.entity_type = 'turn' THEN e.entity_id ELSE (
        SELECT turn_id FROM conversation_attempts WHERE id = e.entity_id
      ) END
      WHERE e.session_id = ? AND e.source_key = ? AND e.entity_type IN ('turn', 'attempt')
    `).get(session_id, `chat-message:${source_message_id}`) || null;
}

function listOrphanConversationSessions({ live_session_ids = [] } = {}) {
  const live = new Set((Array.isArray(live_session_ids) ? live_session_ids : []).map(String));
  return getDb().prepare(`
    SELECT s.*,
      (SELECT COUNT(*) FROM conversation_attempts a
        WHERE a.session_id = s.id AND a.created_at > s.created_at) AS attempts_after_fork
      ,(SELECT COUNT(*) FROM conversation_turns t WHERE t.session_id = s.id) AS current_turn_count
      ,(SELECT COUNT(*) FROM conversation_attempts a WHERE a.session_id = s.id) AS current_attempt_count
      ,(SELECT materialized_turn_count FROM conversation_events e
          WHERE e.session_id = s.id AND e.event_type = 'session_forked'
          ORDER BY e.session_seq LIMIT 1) AS materialized_turn_count
      ,(SELECT materialized_attempt_count FROM conversation_events e
          WHERE e.session_id = s.id AND e.event_type = 'session_forked'
          ORDER BY e.session_seq LIMIT 1) AS materialized_attempt_count
    FROM conversation_sessions s
    WHERE s.parent_session_id IS NOT NULL
    ORDER BY s.created_at, s.id
  `).all().filter((session) => !live.has(session.id)
    && Number(session.attempts_after_fork || 0) === 0
    && (session.materialized_turn_count == null
      || Number(session.current_turn_count) <= Number(session.materialized_turn_count))
    && (session.materialized_attempt_count == null
      || Number(session.current_attempt_count) <= Number(session.materialized_attempt_count)));
}

function discardConversationSession({ session_id }) {
  const d = getDb();
  return runImmediateTransaction(d, () => {
    const session = d.prepare(`SELECT s.id, s.parent_session_id,
      (SELECT COUNT(*) FROM conversation_attempts a
        WHERE a.session_id = s.id AND a.created_at > s.created_at) AS attempts_after_fork,
      (SELECT COUNT(*) FROM conversation_sessions child
        WHERE child.parent_session_id = s.id) AS child_count,
      (SELECT COUNT(*) FROM conversation_turns t WHERE t.session_id = s.id) AS current_turn_count,
      (SELECT COUNT(*) FROM conversation_attempts a WHERE a.session_id = s.id) AS current_attempt_count,
      (SELECT materialized_turn_count FROM conversation_events e
        WHERE e.session_id = s.id AND e.event_type = 'session_forked'
        ORDER BY e.session_seq LIMIT 1) AS materialized_turn_count,
      (SELECT materialized_attempt_count FROM conversation_events e
        WHERE e.session_id = s.id AND e.event_type = 'session_forked'
        ORDER BY e.session_seq LIMIT 1) AS materialized_attempt_count
      FROM conversation_sessions s WHERE s.id = ?`).get(session_id);
    if (!session) return { id: session_id, discarded: true };
    if (!session.parent_session_id) throw new Error('Only forked child sessions can be discarded');
    if (Number(session.attempts_after_fork || 0) !== 0
      || Number(session.child_count || 0) > 0
      || (session.materialized_turn_count != null
        && Number(session.current_turn_count) > Number(session.materialized_turn_count))
      || (session.materialized_attempt_count != null
        && Number(session.current_attempt_count) > Number(session.materialized_attempt_count))) {
      throw new Error('Only unused forked child sessions can be discarded');
    }
    d.prepare('DELETE FROM conversation_sessions WHERE id = ?').run(session_id);
    return { id: session_id, discarded: true };
  });
}

function listConversationActivity(session_id) {
  return getDb().prepare(
    'SELECT * FROM conversation_events WHERE session_id = ? ORDER BY session_seq'
  ).all(session_id).map(_hydrateConversationEvent);
}

function listConversationContext(session_id) {
  return getDb().prepare(`
    SELECT s.* FROM conversation_context_snapshots s
    JOIN conversation_turns t ON t.id = s.turn_id
    WHERE s.session_id = ? ORDER BY t.turn_seq, s.created_at, s.id
  `).all(session_id).map((row) => ({ ...row, messages: [] }));
}

function appendConversationContextGeneration({ session_id, reason, summary, token_count } = {}) {
  if (!session_id) throw new Error('Context generation requires session_id');
  const d = getDb();
  return runImmediateTransaction(d, () => {
    const session = d.prepare('SELECT context_generation FROM conversation_sessions WHERE id = ?').get(session_id);
    if (!session) throw new Error('Conversation session not found');
    const generation = Number(session.context_generation || 1) + 1;
    const row = {
      id: uuidv4(), session_id, generation, reason: reason || 'manual', summary: summary || '',
      token_count: token_count ?? null,
    };
    d.prepare(`INSERT INTO conversation_context_generations
      (id, session_id, generation, reason, summary, token_count)
      VALUES (@id, @session_id, @generation, @reason, @summary, @token_count)`
    ).run(row);
    d.prepare("UPDATE conversation_sessions SET context_generation = ?, updated_at = datetime('now') WHERE id = ?")
      .run(generation, session_id);
    _appendConversationEvent(d, {
      session_id, event_type: 'context_compacted', entity_type: 'context_generation', entity_id: row.id,
      payload: { generation, reason: row.reason, token_count: row.token_count },
    });
    return { ...row, messages: [] };
  });
}

function listConversationContextGenerations(session_id) {
  return getDb().prepare(
    'SELECT * FROM conversation_context_generations WHERE session_id = ? ORDER BY generation'
  ).all(session_id).map((row) => ({ ...row, messages: [] }));
}

function getConversationLineage(session_id) {
  const d = getDb();
  const session = d.prepare('SELECT * FROM conversation_sessions WHERE id = ?').get(session_id);
  if (!session) return null;
  const parent = session.parent_session_id
    ? d.prepare('SELECT * FROM conversation_sessions WHERE id = ?').get(session.parent_session_id) || null
    : null;
  const children = d.prepare(
    'SELECT * FROM conversation_sessions WHERE parent_session_id = ? ORDER BY created_at, id'
  ).all(session_id);
  if (session.forked_from_turn_id) {
    const forkTurn = d.prepare('SELECT turn_seq FROM conversation_turns WHERE id = ?').get(session.forked_from_turn_id);
    session.forked_from_turn_seq = forkTurn?.turn_seq ?? null;
  }
  return { session, parent, children };
}

function revertConversationSession({ session_id, through_turn_id }) {
  const d = getDb();
  return runImmediateTransaction(d, () => {
    const boundary = d.prepare(
      'SELECT turn_seq FROM conversation_turns WHERE id = ? AND session_id = ?'
    ).get(through_turn_id, session_id);
    if (!boundary) throw new Error('Revert boundary turn not found');
    const affected = d.prepare(`SELECT id FROM conversation_turns
      WHERE session_id = ? AND turn_seq > ? AND deleted_at IS NULL ORDER BY turn_seq`
    ).all(session_id, boundary.turn_seq).map((row) => row.id);
    if (affected.length) {
      const marks = affected.map(() => '?').join(',');
      d.prepare(`UPDATE conversation_turns SET deleted_at = datetime('now') WHERE id IN (${marks})`).run(...affected);
    }
    _appendConversationEvent(d, {
      session_id, event_type: 'session_reverted', entity_type: 'turn', entity_id: through_turn_id,
      payload: { through_turn_seq: boundary.turn_seq, affected_turn_ids: affected },
    });
    return getConversationProjection(session_id);
  });
}

function restoreConversationSession({ session_id }) {
  const d = getDb();
  return runImmediateTransaction(d, () => {
    const events = d.prepare(`SELECT * FROM conversation_events
      WHERE session_id = ? AND event_type IN ('session_reverted', 'session_restored')
      ORDER BY session_seq DESC`).all(session_id);
    const restoredReverts = new Set(events.filter((event) => event.event_type === 'session_restored')
      .map((event) => event.revert_event_id).filter(Boolean));
    const revert = events.find((event) => event.event_type === 'session_reverted' && !restoredReverts.has(event.id));
    if (!revert) throw new Error('No reverted conversation state is available to restore');
    const affected = _conversationEventIdArray(_jsonValue(revert.affected_turn_ids_json, []));
    if (affected.length) {
      const marks = affected.map(() => '?').join(',');
      d.prepare(`UPDATE conversation_turns SET deleted_at = NULL
        WHERE session_id = ? AND id IN (${marks}) AND erased_at IS NULL`).run(session_id, ...affected);
    }
    _appendConversationEvent(d, {
      session_id, event_type: 'session_restored', entity_type: 'session', entity_id: session_id,
      payload: { revert_event_id: revert.id, affected_turn_ids: affected },
    });
    return getConversationProjection(session_id);
  });
}

function getConversationIntegrity(session_id) {
  const d = getDb();
  const eventSeqs = d.prepare('SELECT session_seq FROM conversation_events WHERE session_id = ? ORDER BY session_seq')
    .all(session_id).map((row) => Number(row.session_seq));
  const turnSeqs = d.prepare('SELECT turn_seq FROM conversation_turns WHERE session_id = ? ORDER BY turn_seq')
    .all(session_id).map((row) => Number(row.turn_seq));
  const gaps = (values) => values.filter((value, index) => value !== index + 1)
    .map((value, index) => ({ expected: index + 1, actual: value }));
  const duplicates = d.prepare(`SELECT source_message_id FROM (
      SELECT source_message_id FROM conversation_turns WHERE session_id = ? AND source_message_id IS NOT NULL
      UNION ALL
      SELECT source_message_id FROM conversation_attempts WHERE session_id = ? AND source_message_id IS NOT NULL
    ) GROUP BY source_message_id HAVING COUNT(*) > 1 ORDER BY source_message_id`
  ).all(session_id, session_id).map((row) => row.source_message_id);
  const missingContext = d.prepare(`SELECT id FROM conversation_attempts
    WHERE session_id = ? AND status = 'completed' AND context_snapshot_id IS NULL ORDER BY created_at, id`
  ).all(session_id).map((row) => row.id);
  const result = {
    session_id,
    healthy: false,
    event_gaps: gaps(eventSeqs),
    turn_gaps: gaps(turnSeqs),
    duplicate_source_message_ids: duplicates,
    attempts_missing_context: missingContext,
  };
  result.healthy = result.event_gaps.length === 0 && result.turn_gaps.length === 0
    && duplicates.length === 0 && missingContext.length === 0;
  return result;
}

function resolvePromptFamilyClosure(options) {
  return require('../conversation/prompt-purge').resolvePromptFamilyClosure(getDb(), options);
}

function registerPromptArtifactProvenance(input) {
  return require('../conversation/prompt-purge').registerArtifactProvenance(getDb(), input);
}

function _conversationArtifactProvenance(db, sessionId, provenance, artifact) {
  const ownerSessionId = String(sessionId || '').trim();
  if (!ownerSessionId) return null;
  const session = db.prepare('SELECT id,content_generation FROM conversation_sessions WHERE id=?')
    .get(ownerSessionId);
  if (!session) return null;
  if (!provenance || typeof provenance !== 'object') {
    throw Object.assign(new Error('Conversation-derived artifacts require exact provenance'), {
      code: 'prompt_provenance_required',
    });
  }
  return {
    ...provenance,
    ...artifact,
    sessionId: ownerSessionId,
    contentGeneration: Number(provenance.contentGeneration ?? provenance.content_generation
      ?? session.content_generation),
  };
}

function fencePromptFamily(closure, options) {
  return require('../conversation/prompt-purge').fencePromptFamily(getDb(), closure, options);
}

function getPromptPurgeReadiness() {
  const readiness = require('../conversation/prompt-purge').promptPurgeReadiness(getDb());
  let backupCopies = 0;
  try { backupCopies = listBackups().length; } catch { backupCopies = -1; }
  return {
    ...readiness,
    ready: readiness.ready === true && backupCopies >= 0,
    backupCopies,
    reason: readiness.reason || (backupCopies === -1 ? 'backup_inventory_unavailable' : ''),
  };
}

function getLegacyPromptPurgeInventory() {
  return require('../conversation/prompt-purge').legacyPromptPurgeInventory(getDb());
}

function purgePromptFamily(closure, options) {
  return require('../conversation/prompt-purge').purgePromptFamily(getDb(), closure, options);
}

function releasePromptFamilyFence(closure) {
  return require('../conversation/prompt-purge').releasePromptFamilyFence(getDb(), closure);
}

function verifyPromptFamilyAbsent(closure) {
  return require('../conversation/prompt-purge').verifyPromptFamilyAbsent(getDb(), closure);
}

function getPromptMediaReadiness(closure) {
  return require('../conversation/prompt-media-purge').getPromptMediaReadiness(closure);
}

async function purgePromptMedia(closure) {
  return require('../conversation/prompt-media-purge').purgePromptMedia(closure);
}

async function verifyPromptMediaAbsent(closure) {
  return require('../conversation/prompt-media-purge').verifyPromptMediaAbsent(closure);
}

function sanitizePromptPurgeStorage() {
  const d = getDb();
  d.pragma('wal_checkpoint(TRUNCATE)');
  d.exec('VACUUM');
  return { verified: String(d.pragma('quick_check', { simple: true })) === 'ok' };
}

function eraseConversationItem({ session_id, item_type, item_id }) {
  const tables = { turn: 'conversation_turns', attempt: 'conversation_attempts' };
  const table = tables[item_type];
  if (!table) throw new Error('Conversation item_type must be turn or attempt');
  const d = getDb();
  return runImmediateTransaction(d, () => {
    const exists = d.prepare(`SELECT * FROM ${table} WHERE id = ? AND session_id = ?`).get(item_id, session_id);
    if (!exists) throw new Error('Conversation item not found');
    if (exists.erased_at) {
      const prior = d.prepare(`SELECT source_message_ids_json, replicas_json FROM conversation_events
        WHERE session_id = ? AND entity_type = ? AND entity_id = ? AND event_type = ?
        ORDER BY session_seq DESC LIMIT 1`).get(session_id, item_type, item_id, `${item_type}_erased`);
      const storedSourceMessageIds = _conversationEventIdArray(
        _jsonValue(prior?.source_message_ids_json, []),
      );
      const sourceMessageIds = storedSourceMessageIds.length
        ? storedSourceMessageIds : [exists.source_message_id].filter(Boolean);
      const replicas = _conversationEventReplicas(_jsonValue(prior?.replicas_json, []));
      return { id: item_id, erased: true, source_message_ids: sourceMessageIds, replicas };
    }
    const now = new Date().toISOString();
    const sourceIds = new Set();
    const replicaSources = new Map();
    const rememberSource = (replicaSessionId, sourceId) => {
      if (!sourceId) return;
      sourceIds.add(String(sourceId));
      if (!replicaSources.has(replicaSessionId)) replicaSources.set(replicaSessionId, new Set());
      replicaSources.get(replicaSessionId).add(String(sourceId));
    };
    let turnRows = [];
    let attemptRows = [];
    const snapshotRedactionBoundaries = new Map();
    const rememberSnapshotBoundary = (replicaSessionId, turnSeq) => {
      const current = snapshotRedactionBoundaries.get(replicaSessionId);
      if (current == null || Number(turnSeq) < current) {
        snapshotRedactionBoundaries.set(replicaSessionId, Number(turnSeq));
      }
    };
    if (item_type === 'turn') {
      const originTurnId = exists.origin_turn_id || exists.id;
      turnRows = d.prepare(`SELECT * FROM conversation_turns
        WHERE id = ? OR origin_turn_id = ?`).all(originTurnId, originTurnId);
      const turnIds = turnRows.map((row) => row.id);
      const marks = turnIds.map(() => '?').join(',');
      attemptRows = d.prepare(`SELECT * FROM conversation_attempts WHERE turn_id IN (${marks})`).all(...turnIds);
      for (const turn of turnRows) {
        for (const sourceId of _conversationItemAliases(
          d, turn.session_id, 'turn', turn.id, turn.source_message_id,
        )) rememberSource(turn.session_id, sourceId);
        rememberSnapshotBoundary(turn.session_id, turn.turn_seq);
      }
      for (const attempt of attemptRows) {
        for (const sourceId of _conversationItemAliases(
          d, attempt.session_id, 'attempt', attempt.id, attempt.source_message_id,
        )) rememberSource(attempt.session_id, sourceId);
      }
      d.prepare(`UPDATE conversation_turns
        SET prompt = '[permanently erased]', deleted_at = COALESCE(deleted_at, ?), erased_at = ?
        WHERE id IN (${marks})`).run(now, now, ...turnIds);
    } else {
      const originAttemptId = exists.origin_attempt_id || exists.id;
      attemptRows = d.prepare(`SELECT * FROM conversation_attempts
        WHERE id = ? OR origin_attempt_id = ?`).all(originAttemptId, originAttemptId);
      for (const attempt of attemptRows) {
        for (const sourceId of _conversationItemAliases(
          d, attempt.session_id, 'attempt', attempt.id, attempt.source_message_id,
        )) rememberSource(attempt.session_id, sourceId);
        const attemptTurn = d.prepare('SELECT turn_seq FROM conversation_turns WHERE id = ?').get(attempt.turn_id);
        if (attemptTurn) rememberSnapshotBoundary(attempt.session_id, attemptTurn.turn_seq);
      }
    }
    const attemptIds = attemptRows.map((row) => row.id);
    if (attemptIds.length) {
      const marks = attemptIds.map(() => '?').join(',');
      d.prepare(`UPDATE conversation_attempts
        SET response = NULL, deleted_at = COALESCE(deleted_at, ?), erased_at = ?
        WHERE id IN (${marks})`).run(now, now, ...attemptIds);
      d.prepare(`UPDATE conversation_context_snapshots SET token_count = NULL,
        context_window = NULL, token_source = 'redacted'
        WHERE attempt_id IN (${marks})`).run(...attemptIds);
    }
    for (const [replicaSessionId, turnSeq] of snapshotRedactionBoundaries) {
      d.prepare(`UPDATE conversation_context_snapshots
        SET token_count = NULL, context_window = NULL, token_source = 'redacted'
        WHERE session_id = ? AND turn_id IN (
          SELECT id FROM conversation_turns WHERE session_id = ? AND turn_seq >= ?
        )`).run(replicaSessionId, replicaSessionId, turnSeq);
    }
    for (const [replicaSessionId, ids] of replicaSources) {
      for (const sourceId of ids) {
        d.prepare(`UPDATE chat_messages SET content = '[permanently erased]'
          WHERE session_id = ? AND id = ?`).run(replicaSessionId, sourceId);
        d.prepare('DELETE FROM chat_message_parts WHERE session_id = ? AND message_id = ?')
          .run(replicaSessionId, sourceId);
      }
    }
    const replicas = Array.from(replicaSources, ([replicaSessionId, ids]) => ({
      session_id: replicaSessionId, source_message_ids: Array.from(ids),
    }));
    _appendConversationEvent(d, {
      session_id, event_type: `${item_type}_erased`, entity_type: item_type, entity_id: item_id,
      payload: { permanent: true, source_message_ids: Array.from(sourceIds), replicas },
    });
    return { id: item_id, erased: true, source_message_ids: Array.from(sourceIds), replicas };
  });
}

  return {
    CONVERSATION_EVENT_CONTROL_KEYS,
    CONVERSATION_EVENT_INTEGER_COLUMNS,
    CONVERSATION_EVENT_STORAGE_COLUMNS,
    CONVERSATION_EVENT_TEXT_COLUMNS,
    _appendConversationEvent,
    _appendConversationTurn,
    _appendRunAttempt,
    _attachConversationVersionGroups,
    _conversationArtifactProvenance,
    _conversationEventControlColumns,
    _conversationEventControlPayload,
    _conversationEventIdArray,
    _conversationEventPayloadFromRow,
    _conversationEventReplicas,
    _conversationItemAliases,
    _conversationMaterializationError,
    _conversationSourcePayloadHash,
    _createConversationSession,
    _hydrateConversationEvent,
    _insertCanonicalSourceAlias,
    _setConversationDeletion,
    _validatedConversationMaterialization,
    appendConversationContextGeneration,
    appendConversationTurn,
    appendRunAttempt,
    createConversationSession,
    deleteConversationItem,
    discardConversationSession,
    eraseConversationItem,
    fencePromptFamily,
    forkConversationSession,
    getContextSnapshot,
    getConversationIntegrity,
    getConversationLineage,
    getConversationMaterialization,
    getConversationProjection,
    getLegacyPromptPurgeInventory,
    getPromptMediaReadiness,
    getPromptPurgeReadiness,
    listConversationActivity,
    listConversationContext,
    listConversationContextGenerations,
    listConversationTombstonedSourceMessageIds,
    listOrphanConversationSessions,
    materializeConversationTranscript,
    purgePromptFamily,
    purgePromptMedia,
    registerPromptArtifactProvenance,
    releasePromptFamilyFence,
    resolveConversationItemBySourceMessage,
    resolveConversationTurnBySourceMessage,
    resolvePromptFamilyClosure,
    restoreConversationItem,
    restoreConversationSession,
    revertConversationSession,
    sanitizePromptPurgeStorage,
    verifyPromptFamilyAbsent,
    verifyPromptMediaAbsent,
  };
}

module.exports = createConversationModule;
