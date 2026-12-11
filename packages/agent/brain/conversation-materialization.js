'use strict';

// Conversation materialization slice of the Canonical Conversation Ledger,
// extracted verbatim from brain/conversation.js (file-size cap split). The CTM
// source-manifest validator and the transcript materializer keep their exact bodies;
// the ledger primitives they call are injected by createConversationModule() — no
// second db singleton.

function createConversationMaterializationModule({
  getDb,
}) {
function _conversationMaterializationError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

function _validatedConversationMaterialization(input) {
  if (!input || Number(input.schema_version) !== 1) {
    throw _conversationMaterializationError(
      'canonical_schema_unsupported', 'Conversation materialization schema_version must be 1',
    );
  }
  const sessionId = String(input.session_id || '').trim();
  if (!sessionId) {
    throw _conversationMaterializationError(
      'canonical_session_id_required', 'Conversation materialization requires session_id',
    );
  }
  const source = input.source && typeof input.source === 'object' ? input.source : {};
  if (source.kind !== 'ctm' || !String(source.identity_digest || '').trim()) {
    throw _conversationMaterializationError(
      'canonical_source_invalid', 'Conversation materialization requires a complete CTM source manifest',
    );
  }
  const turns = Array.isArray(input.turns) ? input.turns.slice() : [];
  if (Number(source.prompt_count) !== turns.length) {
    throw _conversationMaterializationError(
      'canonical_source_incomplete', 'Conversation materialization prompt_count does not match its turns',
    );
  }
  const primaryItemCount = turns.reduce(
    (count, turn) => count + 1 + (Array.isArray(turn?.attempts) ? turn.attempts.length : 0), 0,
  );
  if (!Number.isInteger(Number(source.row_count)) || Number(source.row_count) < primaryItemCount) {
    throw _conversationMaterializationError(
      'canonical_source_incomplete', 'Conversation materialization row_count omits mutable transcript items',
    );
  }

  const seenAliases = new Map();
  const seenTurns = new Set();
  const normalized = turns.map((turn, turnIndex) => {
    const sourceMessageId = String(turn?.source_message_id || '').trim();
    if (!sourceMessageId || seenTurns.has(sourceMessageId)) {
      throw _conversationMaterializationError(
        'canonical_source_identity_conflict', 'Conversation turn source identities must be unique',
        { source_message_id: sourceMessageId },
      );
    }
    seenTurns.add(sourceMessageId);
    const normalizeAliases = (item, itemType, ordinal) => {
      const aliases = Array.isArray(item?.source_aliases) ? item.source_aliases : [];
      if (!aliases.some((entry) => String(entry?.source_message_id || '').trim() === String(item.source_message_id))) {
        throw _conversationMaterializationError(
          'canonical_source_incomplete', `Conversation ${itemType} omits its primary source alias`,
          { source_message_id: item.source_message_id },
        );
      }
      return aliases.map((entry) => {
        const alias = String(entry?.source_message_id || '').trim();
        const payloadHash = String(entry?.payload_hash || '').trim();
        const sourceOrdinal = Number(entry?.source_ordinal ?? ordinal);
        if (!alias || !payloadHash || !Number.isInteger(sourceOrdinal) || sourceOrdinal < 0) {
          throw _conversationMaterializationError(
            'canonical_source_invalid', `Conversation ${itemType} has an invalid source alias`,
          );
        }
        const owner = `${itemType}:${item.source_message_id}`;
        const prior = seenAliases.get(alias);
        if (prior && prior !== owner) {
          throw _conversationMaterializationError(
            'canonical_source_identity_conflict', `Source identity ${alias} belongs to multiple items`,
          );
        }
        seenAliases.set(alias, owner);
        return {
          source_message_id: alias,
          source_role: String(entry.source_role || ''),
          source_ordinal: sourceOrdinal,
          payload_hash: payloadHash,
        };
      });
    };
    const turnOrdinal = Number(turn.source_ordinal);
    if (!Number.isInteger(turnOrdinal) || turnOrdinal < 0 || turn.prompt == null) {
      throw _conversationMaterializationError('canonical_source_invalid', 'Conversation turn is incomplete');
    }
    const attempts = (Array.isArray(turn.attempts) ? turn.attempts : []).map((attempt) => {
      const attemptSource = String(attempt?.source_message_id || '').trim();
      const attemptOrdinal = Number(attempt?.source_ordinal);
      if (!attemptSource || !Number.isInteger(attemptOrdinal) || attemptOrdinal < 0) {
        throw _conversationMaterializationError('canonical_source_invalid', 'Conversation attempt is incomplete');
      }
      return {
        ...attempt,
        source_message_id: attemptSource,
        source_ordinal: attemptOrdinal,
        source_aliases: normalizeAliases(attempt, 'attempt', attemptOrdinal),
      };
    }).sort((left, right) => left.source_ordinal - right.source_ordinal);
    return {
      ...turn,
      source_message_id: sourceMessageId,
      source_ordinal: turnOrdinal,
      parent_source_message_id: turn.parent_source_message_id
        ? String(turn.parent_source_message_id).trim() : null,
      prompt: String(turn.prompt),
      attachments: Array.isArray(turn.attachments) ? turn.attachments : [],
      source_aliases: normalizeAliases(turn, 'turn', turnOrdinal),
      attempts,
      _input_index: turnIndex,
    };
  }).sort((left, right) => left.source_ordinal - right.source_ordinal);

  const priorTurns = new Set();
  for (const turn of normalized) {
    if (turn.parent_source_message_id && !priorTurns.has(turn.parent_source_message_id)) {
      throw _conversationMaterializationError(
        'canonical_source_topology_invalid',
        `Conversation turn ${turn.source_message_id} has a missing or forward parent`,
      );
    }
    priorTurns.add(turn.source_message_id);
  }
  return { sessionId, source, turns: normalized, title: String(input.title || '') };
}

function _conversationItemAliases(d, sessionId, itemType, itemId, primarySource) {
  const aliases = d.prepare(`SELECT source_message_id FROM conversation_item_sources
    WHERE session_id = ? AND item_type = ? AND item_id = ?
    ORDER BY source_ordinal, source_message_id`).all(sessionId, itemType, itemId)
    .map((row) => String(row.source_message_id));
  if (primarySource && !aliases.includes(String(primarySource))) aliases.unshift(String(primarySource));
  return aliases;
}

function getConversationMaterialization(session_id) {
  if (!session_id) return null;
  return getDb().prepare('SELECT * FROM conversation_materializations WHERE session_id = ?').get(session_id) || null;
}

function resolveConversationItemBySourceMessage(session_id, source_message_id) {
  if (!session_id || !source_message_id) return null;
  const d = getDb();
  const alias = d.prepare(`SELECT item_type, item_id FROM conversation_item_sources
    WHERE session_id = ? AND source_message_id = ?`).get(session_id, source_message_id);
  if (alias) {
    if (alias.item_type === 'turn') {
      return { ...alias, turn_id: alias.item_id, source_message_id };
    }
    const attempt = d.prepare(
      'SELECT turn_id FROM conversation_attempts WHERE id = ? AND session_id = ?'
    ).get(alias.item_id, session_id);
    return attempt ? { ...alias, turn_id: attempt.turn_id, source_message_id } : null;
  }
  const turn = d.prepare(
    'SELECT id FROM conversation_turns WHERE session_id = ? AND source_message_id = ?'
  ).get(session_id, source_message_id);
  if (turn) return { item_type: 'turn', item_id: turn.id, turn_id: turn.id, source_message_id };
  const attempt = d.prepare(
    'SELECT id, turn_id FROM conversation_attempts WHERE session_id = ? AND source_message_id = ?'
  ).get(session_id, source_message_id);
  return attempt
    ? { item_type: 'attempt', item_id: attempt.id, turn_id: attempt.turn_id, source_message_id }
    : null;
}

  return {
    _conversationItemAliases,
    _conversationMaterializationError,
    _validatedConversationMaterialization,
    getConversationMaterialization,
    resolveConversationItemBySourceMessage,
  };
}

module.exports = createConversationMaterializationModule;
