// @a4-section pg-backend/handlers-f mode=object (31 members of object HANDLERS) -- moved verbatim from ../pg-backend.js (V lines 9969-10615) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let HANDLERS, PROMOTION_STATUS_CASE, appendConversationEventPg, chatJsonValue, conversationEventIdArrayPg,
  conversationEventReplicasPg, conversationIntFields, conversationItemAliasesPg, conversationProjectionPg,
  harvestStateSelect, hydrateConversationEventPg, modelDefaultSelect, modelTaskScoreSelect, trainingRunSelect,
  withPgTx;
srv.$mirrors({
  HANDLERS: (v) => { HANDLERS = v; }, PROMOTION_STATUS_CASE: (v) => { PROMOTION_STATUS_CASE = v; },
  appendConversationEventPg: (v) => { appendConversationEventPg = v; },
  chatJsonValue: (v) => { chatJsonValue = v; },
  conversationEventIdArrayPg: (v) => { conversationEventIdArrayPg = v; },
  conversationEventReplicasPg: (v) => { conversationEventReplicasPg = v; },
  conversationIntFields: (v) => { conversationIntFields = v; },
  conversationItemAliasesPg: (v) => { conversationItemAliasesPg = v; },
  conversationProjectionPg: (v) => { conversationProjectionPg = v; },
  harvestStateSelect: (v) => { harvestStateSelect = v; },
  hydrateConversationEventPg: (v) => { hydrateConversationEventPg = v; },
  modelDefaultSelect: (v) => { modelDefaultSelect = v; },
  modelTaskScoreSelect: (v) => { modelTaskScoreSelect = v; },
  trainingRunSelect: (v) => { trainingRunSelect = v; }, withPgTx: (v) => { withPgTx = v; },
});
srv.$members(() => ({
// @a4-prelude-end
  async forkConversationSession(pool, [input = {}, forcedId]) {
    return withPgTx(pool, async (client) => {
      const sourceResult = await client.query(
        'SELECT * FROM memda.conversation_sessions WHERE id = $1', [input.source_session_id]);
      const boundaryResult = await client.query(
        `SELECT * FROM memda.conversation_turns
          WHERE id = $1 AND session_id = $2 AND deleted_at IS NULL AND erased_at IS NULL`,
        [input.through_turn_id, input.source_session_id]);
      const source = sourceResult.rows[0];
      const boundary = boundaryResult.rows[0];
      if (!source || !boundary) throw new Error('Fork source session or turn not found');
      const child = await HANDLERS.createConversationSession(client, [{
        id: forcedId != null ? String(forcedId) : undefined,
        title: input.title || source.title,
        parent_session_id: input.source_session_id,
        forked_from_turn_id: input.through_turn_id,
        fork_mode: input.fork_mode || 'conversation_only',
        worktree_path: input.worktree_path,
      }]);
      const sourceTurnsResult = await client.query(
        `SELECT * FROM memda.conversation_turns
          WHERE session_id = $1 AND turn_seq <= $2
            AND deleted_at IS NULL AND erased_at IS NULL
          ORDER BY turn_seq`,
        [input.source_session_id, boundary.turn_seq]);
      const sourceTurns = sourceTurnsResult.rows;
      let childParentTurnId = null;
      for (const sourceTurn of sourceTurns) {
        const isBoundary = sourceTurn.id === input.through_turn_id;
        const turn = await HANDLERS.appendConversationTurn(client, [{
          session_id: child.id,
          prompt: isBoundary && input.replacement_prompt != null ? input.replacement_prompt : sourceTurn.prompt,
          attachments: [],
          parent_turn_id: childParentTurnId,
          source_message_id: isBoundary && input.replacement_prompt != null
            ? input.replacement_source_message_id : sourceTurn.source_message_id,
          origin_turn_id: isBoundary && input.replacement_prompt != null
            ? null : (sourceTurn.origin_turn_id || sourceTurn.id),
        }]);
        childParentTurnId = turn.id;
        if (!isBoundary || input.replacement_prompt == null) {
          const attempts = await client.query(
            `SELECT * FROM memda.conversation_attempts
              WHERE turn_id = $1 AND deleted_at IS NULL ORDER BY attempt_no`, [sourceTurn.id]);
          for (const attempt of attempts.rows) {
            const snapshotResult = attempt.context_snapshot_id
              ? await client.query('SELECT * FROM memda.conversation_context_snapshots WHERE id = $1', [attempt.context_snapshot_id])
              : { rows: [] };
            const snapshot = snapshotResult.rows[0];
            await HANDLERS.appendRunAttempt(client, [{
              session_id: child.id,
              turn_id: turn.id,
              status: attempt.status,
              provider: attempt.provider,
              model_id: attempt.model_id,
              response: attempt.response,
              source_message_id: attempt.source_message_id,
              token_count: snapshot?.token_count,
              context_window: snapshot?.context_window,
              context_generation: snapshot?.context_generation,
              token_source: snapshot?.token_source,
              model_registry_id: snapshot?.model_registry_id,
              head_uuid: snapshot?.head_uuid,
              active_path_leaf_count: snapshot?.active_path_leaf_count,
              context_state_present: Boolean(snapshot),
              origin_attempt_id: attempt.origin_attempt_id || attempt.id,
              created_at: attempt.created_at,
              completed_at: attempt.completed_at,
            }]);
          }
        }
      }
      const materializedAt = new Date().toISOString().replace('T', ' ').replace('Z', '');
      await client.query(
        'UPDATE memda.conversation_sessions SET created_at = $1, updated_at = $1 WHERE id = $2',
        [materializedAt, child.id]);
      const counts = await client.query(`SELECT
        (SELECT COUNT(*) FROM memda.conversation_turns WHERE session_id = $1) AS turn_count,
        (SELECT COUNT(*) FROM memda.conversation_attempts WHERE session_id = $1) AS attempt_count,
        (SELECT COUNT(*) FROM memda.conversation_events WHERE session_id = $1) AS event_count`,
      [child.id]);
      await client.query(`UPDATE memda.conversation_events SET
        materialized_turn_count = $1, materialized_attempt_count = $2,
        materialized_event_count = $3
        WHERE session_id = $4 AND event_type = 'session_forked'`, [
        Number(counts.rows[0].turn_count), Number(counts.rows[0].attempt_count),
        Number(counts.rows[0].event_count), child.id,
      ]);
      return { ...child, created_at: materializedAt, updated_at: materializedAt };
    });
  },
  async deleteConversationItem(pool, [input = {}]) {
    return HANDLERS._setConversationDeletion(pool, [input, true]);
  },
  async restoreConversationItem(pool, [input = {}]) {
    return HANDLERS._setConversationDeletion(pool, [input, false]);
  },
  async _setConversationDeletion(pool, [input = {}, deleted]) {
    const table = input.item_type === 'turn' ? 'conversation_turns'
      : (input.item_type === 'attempt' ? 'conversation_attempts' : '');
    if (!table) throw new Error('Conversation item_type must be turn or attempt');
    return withPgTx(pool, async (client) => {
      const item = await client.query(
        `SELECT deleted_at, erased_at FROM memda.${table} WHERE id = $1 AND session_id = $2`,
        [input.item_id, input.session_id]);
      if (!item.rows[0]) throw new Error('Conversation item not found');
      if (!deleted && item.rows[0].erased_at) {
        throw new Error('Permanently erased conversation items cannot be restored');
      }
      if (Boolean(item.rows[0].deleted_at) === Boolean(deleted)) {
        return { id: input.item_id, deleted, changed: false };
      }
      const result = await client.query(
        `UPDATE memda.${table} SET deleted_at = ${deleted ? "to_char(now(), 'YYYY-MM-DD HH24:MI:SS')" : 'NULL'}
          WHERE id = $1 AND session_id = $2`,
        [input.item_id, input.session_id]);
      if (!result.rowCount) throw new Error('Conversation item not found');
      await appendConversationEventPg(client, {
        session_id: input.session_id,
        event_type: deleted ? `${input.item_type}_deleted` : `${input.item_type}_restored`,
        entity_type: input.item_type,
        entity_id: input.item_id,
      });
      return { id: input.item_id, deleted, changed: true };
    });
  },
  async listConversationTombstonedSourceMessageIds(pool, [sessionId]) {
    if (!sessionId) return [];
    const turnsResult = await pool.query(
      'SELECT id, source_message_id, deleted_at FROM memda.conversation_turns WHERE session_id = $1',
      [sessionId]);
    const turns = turnsResult.rows;
    const hiddenTurns = new Set();
    for (const turn of turns) {
      if (turn.deleted_at) hiddenTurns.add(turn.id);
    }
    const hidden = new Set();
    for (const turn of turns) {
      if (hiddenTurns.has(turn.id)) {
        const aliases = await conversationItemAliasesPg(
          pool, sessionId, 'turn', turn.id, turn.source_message_id,
        );
        aliases.forEach((sourceId) => hidden.add(sourceId));
      }
    }
    const attempts = await pool.query(
      'SELECT id, turn_id, source_message_id, deleted_at FROM memda.conversation_attempts WHERE session_id = $1',
      [sessionId]);
    for (const attempt of attempts.rows) {
      if (attempt.deleted_at || hiddenTurns.has(attempt.turn_id)) {
        const aliases = await conversationItemAliasesPg(
          pool, sessionId, 'attempt', attempt.id, attempt.source_message_id,
        );
        aliases.forEach((sourceId) => hidden.add(sourceId));
      }
    }
    return Array.from(hidden);
  },
  async resolveConversationTurnBySourceMessage(pool, [sessionId, sourceMessageId]) {
    if (!sessionId || !sourceMessageId) return null;
    const resolved = await HANDLERS.resolveConversationItemBySourceMessage(
      pool, [sessionId, sourceMessageId],
    );
    if (resolved?.turn_id) {
      const byAlias = await pool.query(
        'SELECT * FROM memda.conversation_turns WHERE id = $1 AND session_id = $2',
        [resolved.turn_id, sessionId]);
      if (byAlias.rows[0]) return conversationIntFields(byAlias.rows[0]);
    }
    let result = await pool.query(
      'SELECT * FROM memda.conversation_turns WHERE session_id = $1 AND source_message_id = $2 LIMIT 1',
      [sessionId, sourceMessageId]);
    if (!result.rows[0]) {
      result = await pool.query(
        `SELECT t.* FROM memda.conversation_attempts a
           JOIN memda.conversation_turns t ON t.id = a.turn_id
          WHERE a.session_id = $1 AND a.source_message_id = $2 LIMIT 1`,
        [sessionId, sourceMessageId]);
    }
    if (!result.rows[0]) {
      result = await pool.query(
        `SELECT t.* FROM memda.conversation_events e
           JOIN memda.conversation_turns t ON t.id = CASE WHEN e.entity_type = 'turn' THEN e.entity_id ELSE (
             SELECT turn_id FROM memda.conversation_attempts WHERE id = e.entity_id
           ) END
          WHERE e.session_id = $1 AND e.source_key = $2 AND e.entity_type IN ('turn', 'attempt')
          LIMIT 1`,
        [sessionId, `chat-message:${sourceMessageId}`]);
    }
    return conversationIntFields(result.rows[0]);
  },
  async listOrphanConversationSessions(pool, [options = {}]) {
    const live = new Set((Array.isArray(options.live_session_ids) ? options.live_session_ids : []).map(String));
    const { rows } = await pool.query(
      `SELECT s.*,
              (SELECT COUNT(*) FROM memda.conversation_attempts a
                WHERE a.session_id = s.id AND a.created_at > s.created_at) AS attempts_after_fork,
              (SELECT COUNT(*) FROM memda.conversation_turns t
                WHERE t.session_id = s.id) AS current_turn_count,
              (SELECT COUNT(*) FROM memda.conversation_attempts a
                WHERE a.session_id = s.id) AS current_attempt_count,
              (SELECT materialized_turn_count FROM memda.conversation_events e
                WHERE e.session_id = s.id AND e.event_type = 'session_forked'
                ORDER BY e.session_seq LIMIT 1) AS materialized_turn_count,
              (SELECT materialized_attempt_count FROM memda.conversation_events e
                WHERE e.session_id = s.id AND e.event_type = 'session_forked'
                ORDER BY e.session_seq LIMIT 1) AS materialized_attempt_count
         FROM memda.conversation_sessions s
        WHERE s.parent_session_id IS NOT NULL
        ORDER BY s.created_at, s.id`);
    return rows.map(conversationIntFields).filter((session) => !live.has(session.id)
      && Number(session.attempts_after_fork || 0) === 0
      && (session.materialized_turn_count == null
        || Number(session.current_turn_count) <= Number(session.materialized_turn_count))
      && (session.materialized_attempt_count == null
        || Number(session.current_attempt_count) <= Number(session.materialized_attempt_count)));
  },
  async listConversationActivity(pool, [sessionId]) {
    const { rows } = await pool.query(
      'SELECT * FROM memda.conversation_events WHERE session_id = $1 ORDER BY session_seq', [sessionId]);
    return rows.map(hydrateConversationEventPg);
  },
  async listConversationContext(pool, [sessionId]) {
    const { rows } = await pool.query(
      `SELECT s.* FROM memda.conversation_context_snapshots s
         JOIN memda.conversation_turns t ON t.id = s.turn_id
        WHERE s.session_id = $1 ORDER BY t.turn_seq, s.created_at, s.id`, [sessionId]);
    return rows.map((raw) => {
      const row = conversationIntFields(raw);
      return { ...row, messages: [] };
    });
  },
  async appendConversationContextGeneration(pool, [input = {}]) {
    if (!input.session_id) throw new Error('Context generation requires session_id');
    return withPgTx(pool, async (client) => {
      const sessionResult = await client.query(
        'SELECT context_generation FROM memda.conversation_sessions WHERE id = $1 FOR UPDATE',
        [input.session_id]);
      if (!sessionResult.rows[0]) throw new Error('Conversation session not found');
      const generation = Number(sessionResult.rows[0].context_generation || 1) + 1;
      const id = require('crypto').randomUUID();
      const inserted = await client.query(`INSERT INTO memda.conversation_context_generations
        (id, session_id, generation, reason, summary, token_count, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, to_char(now(), 'YYYY-MM-DD HH24:MI:SS')) RETURNING *`,
      [id, input.session_id, generation, input.reason || 'manual', input.summary || '',
        input.token_count ?? null]);
      await client.query(`UPDATE memda.conversation_sessions
        SET context_generation = $1, updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS') WHERE id = $2`,
      [generation, input.session_id]);
      await appendConversationEventPg(client, {
        session_id: input.session_id, event_type: 'context_compacted',
        entity_type: 'context_generation', entity_id: id,
        payload: { generation, reason: input.reason || 'manual', token_count: input.token_count ?? null },
      });
      const row = conversationIntFields(inserted.rows[0]);
      return { ...row, messages: [] };
    });
  },
  async listConversationContextGenerations(pool, [sessionId]) {
    const { rows } = await pool.query(
      'SELECT * FROM memda.conversation_context_generations WHERE session_id = $1 ORDER BY generation',
      [sessionId]);
    return rows.map((raw) => {
      const row = conversationIntFields(raw);
      return { ...row, messages: [] };
    });
  },
  async getConversationLineage(pool, [sessionId]) {
    const sessionResult = await pool.query('SELECT * FROM memda.conversation_sessions WHERE id = $1', [sessionId]);
    const session = sessionResult.rows[0];
    if (!session) return null;
    const parent = session.parent_session_id
      ? (await pool.query('SELECT * FROM memda.conversation_sessions WHERE id = $1', [session.parent_session_id])).rows[0] || null
      : null;
    const children = await pool.query(
      'SELECT * FROM memda.conversation_sessions WHERE parent_session_id = $1 ORDER BY created_at, id',
      [sessionId]);
    return { session, parent, children: children.rows };
  },
  async revertConversationSession(pool, [input = {}]) {
    return withPgTx(pool, async (client) => {
      const boundary = await client.query(
        'SELECT turn_seq FROM memda.conversation_turns WHERE id = $1 AND session_id = $2',
        [input.through_turn_id, input.session_id]);
      if (!boundary.rows[0]) throw new Error('Revert boundary turn not found');
      const affectedResult = await client.query(`SELECT id FROM memda.conversation_turns
        WHERE session_id = $1 AND turn_seq > $2 AND deleted_at IS NULL ORDER BY turn_seq`,
      [input.session_id, boundary.rows[0].turn_seq]);
      const affected = affectedResult.rows.map((row) => row.id);
      if (affected.length) await client.query(
        `UPDATE memda.conversation_turns SET deleted_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
          WHERE session_id = $1 AND id = ANY($2::text[])`, [input.session_id, affected]);
      await appendConversationEventPg(client, {
        session_id: input.session_id, event_type: 'session_reverted', entity_type: 'turn',
        entity_id: input.through_turn_id,
        payload: { through_turn_seq: Number(boundary.rows[0].turn_seq), affected_turn_ids: affected },
      });
      return conversationProjectionPg(client, input.session_id, false);
    });
  },
  async restoreConversationSession(pool, [input = {}]) {
    return withPgTx(pool, async (client) => {
      const events = await client.query(`SELECT * FROM memda.conversation_events
        WHERE session_id = $1 AND event_type IN ('session_reverted', 'session_restored')
        ORDER BY session_seq DESC`, [input.session_id]);
      const restored = new Set(events.rows.filter((event) => event.event_type === 'session_restored')
        .map((event) => event.revert_event_id).filter(Boolean));
      const revert = events.rows.find((event) => event.event_type === 'session_reverted' && !restored.has(event.id));
      if (!revert) throw new Error('No reverted conversation state is available to restore');
      const affected = conversationEventIdArrayPg(chatJsonValue(revert.affected_turn_ids_json, []));
      if (affected.length) await client.query(`UPDATE memda.conversation_turns SET deleted_at = NULL
        WHERE session_id = $1 AND id = ANY($2::text[]) AND erased_at IS NULL`, [input.session_id, affected]);
      await appendConversationEventPg(client, {
        session_id: input.session_id, event_type: 'session_restored', entity_type: 'session',
        entity_id: input.session_id, payload: { revert_event_id: revert.id, affected_turn_ids: affected },
      });
      return conversationProjectionPg(client, input.session_id, false);
    });
  },
  async getConversationIntegrity(pool, [sessionId]) {
    const [events, turns, duplicates, missing] = await Promise.all([
      pool.query('SELECT session_seq FROM memda.conversation_events WHERE session_id = $1 ORDER BY session_seq', [sessionId]),
      pool.query('SELECT turn_seq FROM memda.conversation_turns WHERE session_id = $1 ORDER BY turn_seq', [sessionId]),
      pool.query(`SELECT source_message_id FROM (
        SELECT source_message_id FROM memda.conversation_turns WHERE session_id = $1 AND source_message_id IS NOT NULL
        UNION ALL SELECT source_message_id FROM memda.conversation_attempts WHERE session_id = $1 AND source_message_id IS NOT NULL
      ) ids GROUP BY source_message_id HAVING COUNT(*) > 1 ORDER BY source_message_id`, [sessionId]),
      pool.query(`SELECT id FROM memda.conversation_attempts
        WHERE session_id = $1 AND status = 'completed' AND context_snapshot_id IS NULL ORDER BY created_at, id`, [sessionId]),
    ]);
    const gaps = (values) => values.filter((value, index) => Number(value) !== index + 1)
      .map((value, index) => ({ expected: index + 1, actual: Number(value) }));
    const result = {
      session_id: sessionId,
      healthy: false,
      event_gaps: gaps(events.rows.map((row) => row.session_seq)),
      turn_gaps: gaps(turns.rows.map((row) => row.turn_seq)),
      duplicate_source_message_ids: duplicates.rows.map((row) => row.source_message_id),
      attempts_missing_context: missing.rows.map((row) => row.id),
    };
    result.healthy = Object.entries(result).filter(([key]) => !['session_id', 'healthy'].includes(key))
      .every(([, value]) => value.length === 0);
    return result;
  },
  async eraseConversationItem(pool, [input = {}]) {
    const table = input.item_type === 'turn' ? 'conversation_turns'
      : (input.item_type === 'attempt' ? 'conversation_attempts' : '');
    if (!table) throw new Error('Conversation item_type must be turn or attempt');
    return withPgTx(pool, async (client) => {
      const existsResult = await client.query(
        `SELECT * FROM memda.${table} WHERE id = $1 AND session_id = $2`,
        [input.item_id, input.session_id]);
      const exists = existsResult.rows[0];
      if (!exists) throw new Error('Conversation item not found');
      if (exists.erased_at) {
        const prior = await client.query(`SELECT source_message_ids_json, replicas_json
          FROM memda.conversation_events
          WHERE session_id = $1 AND entity_type = $2 AND entity_id = $3 AND event_type = $4
          ORDER BY session_seq DESC LIMIT 1`, [
          input.session_id, input.item_type, input.item_id, `${input.item_type}_erased`,
        ]);
        const storedSourceIds = conversationEventIdArrayPg(
          chatJsonValue(prior.rows[0]?.source_message_ids_json, []),
        );
        return {
          id: input.item_id,
          erased: true,
          source_message_ids: storedSourceIds.length
            ? storedSourceIds : [exists.source_message_id].filter(Boolean),
          replicas: conversationEventReplicasPg(chatJsonValue(prior.rows[0]?.replicas_json, [])),
        };
      }
      const replicaSources = new Map();
      const remember = (sessionId, sourceId) => {
        if (!sourceId) return;
        if (!replicaSources.has(sessionId)) replicaSources.set(sessionId, new Set());
        replicaSources.get(sessionId).add(String(sourceId));
      };
      let attemptRows = [];
      const snapshotRedactionBoundaries = new Map();
      const rememberSnapshotBoundary = (sessionId, turnSeq) => {
        const current = snapshotRedactionBoundaries.get(sessionId);
        if (current == null || Number(turnSeq) < current) {
          snapshotRedactionBoundaries.set(sessionId, Number(turnSeq));
        }
      };
      if (input.item_type === 'turn') {
        const origin = exists.origin_turn_id || exists.id;
        const turns = await client.query(
          'SELECT * FROM memda.conversation_turns WHERE id = $1 OR origin_turn_id = $1', [origin]);
        for (const turn of turns.rows) {
          const aliases = await conversationItemAliasesPg(
            client, turn.session_id, 'turn', turn.id, turn.source_message_id,
          );
          aliases.forEach((sourceId) => remember(turn.session_id, sourceId));
          rememberSnapshotBoundary(turn.session_id, turn.turn_seq);
        }
        const turnIds = turns.rows.map((turn) => turn.id);
        const attempts = await client.query(
          'SELECT * FROM memda.conversation_attempts WHERE turn_id = ANY($1::text[])', [turnIds]);
        attemptRows = attempts.rows;
        for (const attempt of attemptRows) {
          const aliases = await conversationItemAliasesPg(
            client, attempt.session_id, 'attempt', attempt.id, attempt.source_message_id,
          );
          aliases.forEach((sourceId) => remember(attempt.session_id, sourceId));
        }
        await client.query(`UPDATE memda.conversation_turns
          SET prompt = '[permanently erased]',
              deleted_at = COALESCE(deleted_at, to_char(now(), 'YYYY-MM-DD HH24:MI:SS')),
              erased_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
          WHERE id = ANY($1::text[])`, [turnIds]);
      } else {
        const origin = exists.origin_attempt_id || exists.id;
        const attempts = await client.query(
          `SELECT a.*, t.turn_seq FROM memda.conversation_attempts a
            JOIN memda.conversation_turns t ON t.id = a.turn_id
            WHERE a.id = $1 OR a.origin_attempt_id = $1`, [origin]);
        attemptRows = attempts.rows;
        for (const attempt of attemptRows) {
          const aliases = await conversationItemAliasesPg(
            client, attempt.session_id, 'attempt', attempt.id, attempt.source_message_id,
          );
          aliases.forEach((sourceId) => remember(attempt.session_id, sourceId));
          rememberSnapshotBoundary(attempt.session_id, attempt.turn_seq);
        }
      }
      const attemptIds = attemptRows.map((attempt) => attempt.id);
      if (attemptIds.length) {
        await client.query(`UPDATE memda.conversation_attempts
          SET response = NULL,
              deleted_at = COALESCE(deleted_at, to_char(now(), 'YYYY-MM-DD HH24:MI:SS')),
              erased_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')
          WHERE id = ANY($1::text[])`, [attemptIds]);
        await client.query(`UPDATE memda.conversation_context_snapshots
          SET token_count = NULL, context_window = NULL, token_source = 'redacted'
          WHERE attempt_id = ANY($1::text[])`, [attemptIds]);
      }
      for (const [replicaSessionId, turnSeq] of snapshotRedactionBoundaries) {
        await client.query(`UPDATE memda.conversation_context_snapshots s
          SET token_count = NULL, context_window = NULL, token_source = 'redacted'
          FROM memda.conversation_turns t
          WHERE s.turn_id = t.id AND s.session_id = $1
            AND t.session_id = $1 AND t.turn_seq >= $2`, [replicaSessionId, turnSeq]);
      }
      const replicas = Array.from(replicaSources, ([sessionId, ids]) => ({
        session_id: sessionId, source_message_ids: Array.from(ids),
      }));
      const sourceMessageIds = Array.from(new Set(replicas.flatMap((replica) => replica.source_message_ids)));
      await appendConversationEventPg(client, {
        session_id: input.session_id, event_type: `${input.item_type}_erased`,
        entity_type: input.item_type, entity_id: input.item_id,
        payload: { permanent: true, source_message_ids: sourceMessageIds, replicas },
      });
      return { id: input.item_id, erased: true, source_message_ids: sourceMessageIds, replicas };
    });
  },
  // --- memda.harvest_state ---
  async updateHarvestState(pool, [source, data = {}]) {
    await pool.query(
      `INSERT INTO memda.harvest_state (source, last_processed_at, last_session_id, total_harvested, updated_at)
       VALUES ($1, $2, $3, $4, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (source) DO UPDATE SET
         last_processed_at = excluded.last_processed_at,
         last_session_id = excluded.last_session_id,
         total_harvested = memda.harvest_state.total_harvested + excluded.total_harvested,
         updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
      [source, data.lastProcessedAt || null, data.lastSessionId || null, data.totalHarvested || 0],
    );
    return undefined;
  },

  async getHarvestState(pool, [source]) {
    const { rows } = await pool.query(`SELECT ${harvestStateSelect('h')} FROM memda.harvest_state h WHERE h.source = $1`, [source]);
    return rows[0] || null;
  },
  // --- memda.model_defaults ---
  async setModelDefault(pool, [taskType, modelRegistryId, strategy, quorumSize]) {
    if (!taskType) throw new Error('Default requires taskType');
    // strategy/quorum_size set explicitly — schema-port drops SQLite's DEFAULTs
    // ('single' / 1), so a NULL here would diverge from SQLite's defaulted row.
    await pool.query(
      `INSERT INTO memda.model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at)
       VALUES ($1, $2, $3, $4, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (task_type) DO UPDATE SET
         model_registry_id = excluded.model_registry_id,
         strategy = excluded.strategy,
         quorum_size = excluded.quorum_size,
         updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
      [taskType, modelRegistryId || null, strategy || 'single', quorumSize || 1]);
    return undefined;
  },
  async getModelDefault(pool, [taskType]) {
    const { rows } = await pool.query(
      `SELECT ${modelDefaultSelect()} FROM memda.model_defaults md WHERE md.task_type = $1`, [taskType]);
    return rows[0] || null;
  },
  async listModelDefaults(pool) {
    // md.* then the LEFT-JOIN extras, in SQLite's SELECT-list order:
    // ...updated_at, model_name, model_id, provider_name, provider_type.
    const { rows } = await pool.query(
      `SELECT ${modelDefaultSelect()},
              mr.display_name AS model_name, mr.model_id AS model_id,
              mp.name AS provider_name, mp.type AS provider_type
       FROM memda.model_defaults md
       LEFT JOIN memda.model_registry mr ON md.model_registry_id = mr.id
       LEFT JOIN memda.model_providers mp ON mr.provider_id = mp.id
       ORDER BY md.task_type`);
    return rows;
  },
  // --- memda.model_task_scores ---
  async upsertModelTaskScore(pool, [model, taskType, stats = {}]) {
    const id = `${model}::${taskType}`;
    // rollout_pct uses COALESCE(excluded, existing) so an upsert that omits it
    // keeps the prior value (matches brain.js). All counters/scores set
    // explicitly since schema-port drops SQLite's DEFAULTs.
    await pool.query(
      `INSERT INTO memda.model_task_scores (id, model, provider, task_type, total_evals, avg_score,
         win_count, strong_win_count, avg_latency_ms, score_7d, score_30d, trend,
         rollout_pct, last_eval_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (model, task_type) DO UPDATE SET
         provider = excluded.provider,
         total_evals = excluded.total_evals,
         avg_score = excluded.avg_score,
         win_count = excluded.win_count,
         strong_win_count = excluded.strong_win_count,
         avg_latency_ms = excluded.avg_latency_ms,
         score_7d = excluded.score_7d,
         score_30d = excluded.score_30d,
         trend = excluded.trend,
         rollout_pct = COALESCE(excluded.rollout_pct, memda.model_task_scores.rollout_pct),
         last_eval_at = excluded.last_eval_at,
         updated_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS')`,
      [id, model, stats.provider || 'unknown', taskType,
        stats.totalEvals || 0, stats.avgScore || 0,
        stats.winCount || 0, stats.strongWinCount || 0,
        stats.avgLatencyMs || 0, stats.score7d ?? null, stats.score30d ?? null,
        stats.trend || null, stats.rolloutPct ?? null, stats.lastEvalAt || null],
    );
    return undefined;
  },
  async getModelTaskScores(pool, [taskType]) {
    const params = [];
    let sql = `SELECT ${modelTaskScoreSelect('m')} FROM memda.model_task_scores m`;
    if (taskType) { params.push(taskType); sql += ` WHERE m.task_type = $${params.length}`; }
    sql += ' ORDER BY m.avg_score DESC';
    const { rows } = await pool.query(sql, params);
    return rows;
  },
  async getPromotionCandidates(pool) {
    const { rows } = await pool.query(
      `SELECT ${modelTaskScoreSelect('m')} FROM memda.model_task_scores m
       WHERE m.total_evals >= 50
         AND m.avg_score >= 0.75
         AND CAST(m.win_count AS double precision) / CASE WHEN m.total_evals = 0 THEN 1 ELSE m.total_evals END >= 0.6
         AND (m.trend = 'improving' OR m.trend = 'stable')
         AND m.rollout_pct < 1.0
       ORDER BY m.avg_score DESC`,
    );
    return rows;
  },
  async getPromotionActivityLog(pool, [limit = 20]) {
    // Row shape mirrors SQLite: all table columns then the derived computed_status.
    const { rows } = await pool.query(
      `SELECT ${modelTaskScoreSelect('m')}, ${PROMOTION_STATUS_CASE} AS computed_status
       FROM memda.model_task_scores m
       WHERE ${PROMOTION_STATUS_CASE} != 'stable'
       ORDER BY m.updated_at DESC
       LIMIT $1`,
      [limit],
    );
    return rows;
  },
  // --- memda.training_runs ---
  async insertTrainingRun(pool, [run = {}, forcedId]) {
    const id = forcedId != null ? String(forcedId) : (run.id || require('crypto').randomUUID());
    await pool.query(
      `INSERT INTO memda.training_runs
         (id, model_name, base_model, data_path, sample_count, hyperparams, status,
          deployed_to_ollama, samples_by_source, samples_by_task, quality_distribution,
          started_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9, $10, $11,
               to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (id) DO NOTHING`,
      [id, run.modelName, run.baseModel, run.dataPath || null,
        run.sampleCount || null,
        run.hyperparams ? JSON.stringify(run.hyperparams) : null,
        run.status || 'pending',
        run.samplesBySource ? JSON.stringify(run.samplesBySource) : null,
        run.samplesByTask ? JSON.stringify(run.samplesByTask) : null,
        run.qualityDistribution ? JSON.stringify(run.qualityDistribution) : null,
        run.startedAt || null],
    );
    return id; // brain.js returns the id string
  },
  async updateTrainingRun(pool, [id, updates = {}]) {
    const sets = [];
    const params = [];
    const set = (col, val) => { params.push(val); sets.push(`${col} = $${params.length}`); };
    if (updates.status !== undefined) set('status', updates.status);
    if (updates.finalLoss !== undefined) set('final_loss', updates.finalLoss);
    if (updates.durationMs !== undefined) set('duration_ms', updates.durationMs);
    if (updates.deployedToOllama !== undefined) set('deployed_to_ollama', updates.deployedToOllama ? 1 : 0);
    if (updates.deployedModelName !== undefined) set('deployed_model_name', updates.deployedModelName);
    if (updates.completedAt !== undefined) set('completed_at', updates.completedAt);
    if (sets.length === 0) return undefined; // brain.js returns early when nothing to set
    params.push(id);
    await pool.query(`UPDATE memda.training_runs SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    return undefined;
  },
  async getTrainingRuns(pool, [opts = {}]) {
    const { status, limit } = opts || {};
    const params = [];
    let sql = `SELECT ${trainingRunSelect('t')} FROM memda.training_runs t`;
    if (status) { params.push(status); sql += ` WHERE t.status = $${params.length}`; }
    sql += ' ORDER BY t.created_at DESC';
    if (limit) { params.push(limit); sql += ` LIMIT $${params.length}`; }
    const { rows } = await pool.query(sql, params);
    return rows;
  },
  // --- workspace_sessions ---
  async addSessionToWorkspace(pool, [workspaceId, sessionId]) {
    const max = await pool.query(
      'SELECT MAX(position)::int AS m FROM ctm.workspace_sessions WHERE workspace_id = $1',
      [workspaceId]);
    const position = (max.rows[0].m || 0) + 1;
    await pool.query(
      `INSERT INTO ctm.workspace_sessions (workspace_id, session_id, position, added_at)
       VALUES ($1, $2, $3, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (workspace_id, session_id)
       DO UPDATE SET position = EXCLUDED.position, added_at = EXCLUDED.added_at`,
      [workspaceId, sessionId, position]);
    return undefined; // db.js addSessionToWorkspace returns void
  },
  async removeSessionFromWorkspace(pool, [workspaceId, sessionId]) {
    await pool.query(
      'DELETE FROM ctm.workspace_sessions WHERE workspace_id = $1 AND session_id = $2',
      [workspaceId, sessionId]);
    return undefined; // db.js removeSessionFromWorkspace returns void
  },
  async getWorkspaceSessions(pool, [workspaceId]) {
    const { rows } = await pool.query(
      'SELECT session_id FROM ctm.workspace_sessions WHERE workspace_id = $1 ORDER BY position',
      [workspaceId]);
    return rows.map((r) => r.session_id); // array of session_id strings, ordered by position
  },
// @a4-epilogue-begin
}), {
  keys: [
    'forkConversationSession', 'deleteConversationItem', 'restoreConversationItem', '_setConversationDeletion',
    'listConversationTombstonedSourceMessageIds', 'resolveConversationTurnBySourceMessage',
    'listOrphanConversationSessions', 'listConversationActivity', 'listConversationContext',
    'appendConversationContextGeneration', 'listConversationContextGenerations', 'getConversationLineage',
    'revertConversationSession', 'restoreConversationSession', 'getConversationIntegrity',
    'eraseConversationItem', 'updateHarvestState', 'getHarvestState', 'setModelDefault', 'getModelDefault',
    'listModelDefaults', 'upsertModelTaskScore', 'getModelTaskScores', 'getPromotionCandidates',
    'getPromotionActivityLog', 'insertTrainingRun', 'updateTrainingRun', 'getTrainingRuns',
    'addSessionToWorkspace', 'removeSessionFromWorkspace', 'getWorkspaceSessions',
  ],
});
}; // @a4-epilogue-end
