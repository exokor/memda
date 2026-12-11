'use strict';

// Row -> record projection for the conversation read contract v3 (lib/conversation-page-v3.js).
//
// These four functions were moved here verbatim, as one whole responsibility, from the builder
// module: the builder is frozen at its file-size ceiling and the observation wiring had to fit
// beside it. They own no SQL, no
// state, no cursors and no diagnostics -- only the projection/turn-window semantics the builder
// calls: message-row -> message, projection (optionally compacted), record normalization and the
// turn window. Names, bodies and comments are unchanged from the builder's originals.
const {
  isTurnStart,
  messageRowToObject,
} = require('./session-messages-page');
const {
  compactConversationMessages,
  projectSessionMessagesPage,
} = require('./session-messages-projection');

const PROJECTOR_VERSION = 3;

function _normalizeRecords(messages) {
  return (Array.isArray(messages) ? messages : []).map((message) => {
    const recordKey = String(message?.recordKey || '').trim();
    const legacyId = String(message?.id || '').trim();
    return {
      ...message,
      ...(recordKey ? { id: recordKey, recordKey } : {}),
      ...(legacyId && legacyId !== recordKey ? { legacyId } : {}),
      ...(message?.historySpan ? {
        syntheticKind: 'compaction-summary',
        projectorVersion: PROJECTOR_VERSION,
      } : {}),
    };
  });
}

function _rowToMessage(row, rowSourceId) {
  if (!row?.durable_v2) {
    return messageRowToObject({ ...row, ctm_session_id: rowSourceId }, {
      includeRowMetadata: true,
    });
  }
  const stableKey = String(row.message_uuid || '');
  const messageIndex = Number(row.message_index);
  return {
    role: row.role,
    kind: row.kind,
    // Turn ownership reads the stored verdict; never re-derive it here.
    provenance: String(row.provenance || ''),
    text: row.text,
    timestamp: Number(row.created_at_ms) > 0
      ? new Date(Number(row.created_at_ms)).toISOString() : '',
    stableKey,
    recordKey: `row:${stableKey}`,
    historyRowUuid: stableKey,
    historyIndex: messageIndex,
    messageIndex,
    orderKey: String(row.order_key || ''),
    turnId: row.turn_id,
    provider: row.provider,
    model: row.model,
    positionKey: String(row.order_key || ''),
    durableV2: true,
  };
}

function _projectRows(rows, rowSourceId, options) {
  const messages = rows.map((row) => _rowToMessage(row, rowSourceId));
  const projected = projectSessionMessagesPage({
    baseMessages: messages,
    streamEvents: [],
    skipStreamTail: true,
    exclusionRows: options.exclusionRows || [],
    filterCodexSynthetic: options.filterCodexSynthetic === true,
    imageManifests: options.imageManifests || null,
  });
  const visible = projected.messages || [];
  return _normalizeRecords(options.compactConversation === true
    ? compactConversationMessages(visible).messages : visible);
}

function _turnWindow(rows, direction, turnLimit, rowSourceId) {
  if (!rows.length) return rows;
  const starts = [];
  rows.forEach((row, index) => {
    const message = _rowToMessage(row, rowSourceId);
    if (isTurnStart(message, index)) starts.push(index);
  });
  if (starts.length <= turnLimit) return rows;
  if (direction === 'newer') return rows.slice(0, starts[turnLimit]);
  return rows.slice(starts[starts.length - turnLimit]);
}

module.exports = {
  PROJECTOR_VERSION,
  _projectRows,
  _turnWindow,
};
