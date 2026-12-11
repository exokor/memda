'use strict';

const {
  messagesToDurableItems,
  messagesToMutations,
} = require('../../lib/conversation-provider-adapters');

const CHUNK_SIZE = 500;

function _canonicalSessionId(db, sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) throw new Error('sessionId is required');
  try { return String(db.resolveSessionId?.(id)?.ctm_session_id || id); }
  catch { return id; }
}

function _sourceId(sessionId, suffix = '') {
  return `test-fixture:${String(sessionId)}${suffix ? `:${suffix}` : ''}`;
}

function _tableExists(db, tableName) {
  try {
    const d = db.dbFor?.(tableName);
    return !!d?.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
    ).get(tableName);
  } catch {
    return false;
  }
}

function _replaceConversationFixtureV2(db, sessionId, messages, options) {
  const canonicalSessionId = _canonicalSessionId(db, options.canonicalSessionId || sessionId);
  const sourceId = String(options.sourceId || _sourceId(sessionId, options.sourceSuffix));
  const list = Array.isArray(messages) ? messages : [];
  const d = db.dbFor('conversation_text_items_v2');
  d.transaction(() => {
    d.prepare('DELETE FROM conversation_projection_outbox_v2 WHERE session_id=?')
      .run(canonicalSessionId);
    d.prepare('DELETE FROM conversation_item_placement_v2 WHERE session_id=?')
      .run(canonicalSessionId);
    d.prepare('DELETE FROM conversation_text_items_v2 WHERE session_id=?')
      .run(canonicalSessionId);
    d.prepare('DELETE FROM conversation_ingest_cursor_v2 WHERE source_id=?').run(sourceId);
  })();
  const result = db.commitConversationBatchV2({
    items: messagesToDurableItems(list.map((message, index) => ({
      ...message,
      uuid: message?.uuid || message?.message_uuid || `${sourceId}:${index}`,
      // The adapter reads provenance off the
      // message; a fixture message is authored by the test, so an unstamped
      // user row IS the human's prompt. A test that wants a harness row says
      // so explicitly with its own `provenance`.
      provenance: message?.provenance || (message?.role === 'user' ? 'human' : ''),
    })), {
      provider: String(options.provider || 'memda'),
      canonicalSessionId,
      sourceId,
    }),
    cursor: {
      sourceId,
      provider: String(options.provider || 'memda'),
      sourceFingerprint: `fixture:${list.length}`,
      byteOffset: list.length,
      sourceSize: list.length,
      parserVersion: 1,
    },
  });
  if (typeof db.seedRowCursorRegistry === 'function') {
    db.seedRowCursorRegistry({ sourceIds: [canonicalSessionId], statFiles: false });
  }
  return { ...result, length: list.length, canonicalSessionId, sourceId };
}

function replaceConversationFixture(db, sessionId, messages, options = {}) {
  if (!_tableExists(db, 'session_message_rows')
      && _tableExists(db, 'conversation_text_items_v2')) {
    return _replaceConversationFixtureV2(db, sessionId, messages, options);
  }
  const canonicalSessionId = _canonicalSessionId(db, options.canonicalSessionId || sessionId);
  const sourceId = String(options.sourceId || _sourceId(sessionId, options.sourceSuffix));
  let source = db.getConversationSource(sourceId);
  if (!source) {
    source = db.enrollConversationSource({
      sourceId,
      provider: 'memda',
      adapterKind: 'structured-projection',
      canonicalSessionId,
      logicalSessionKey: String(options.logicalSessionKey || sessionId),
      lineageGroup: String(options.lineageGroup || sourceId),
      generation: 1,
      parserVersion: 1,
    });
  }

  const list = Array.isArray(messages) ? messages : [];
  const mutations = messagesToMutations(list, {
    memberId: String(options.memberId || 'fixture'),
    locator: 'test-fixture',
  });
  const snapshotEventKeys = mutations.map((mutation) => mutation.sourceEventKey);
  const chunkCount = Math.max(1, Math.ceil(mutations.length / CHUNK_SIZE));
  let result = null;
  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    const final = chunkIndex === chunkCount - 1;
    result = db.commitConversationDelta({
      sourceId,
      provider: 'memda',
      adapterKind: 'structured-projection',
      canonicalSessionId,
      logicalSessionKey: String(options.logicalSessionKey || sessionId),
      lineageGroup: String(options.lineageGroup || sourceId),
      baseSourceVersion: source.sourceVersion,
      generation: source.generation,
      parserVersion: 1,
      observedHwm: { messageCount: list.length },
      committedHwm: final ? { messageCount: list.length } : JSON.parse(source.committedHwm || '{}'),
      continuation: final ? null : { chunk: chunkIndex + 1, chunks: chunkCount },
      snapshotComplete: final,
      deletionProof: final ? 'complete-snapshot' : undefined,
      replaceUnownedProjection: final,
      snapshotEventKeys: final ? snapshotEventKeys : undefined,
      mutations: mutations.slice(chunkIndex * CHUNK_SIZE, (chunkIndex + 1) * CHUNK_SIZE),
      memberProgress: final ? [{
        memberId: 'fixture',
        locator: 'test-fixture',
        fingerprint: `messages:${list.length}`,
        role: 'active',
        generation: source.generation,
        byteCursor: list.length,
        observedSize: list.length,
        committedHwm: { messageCount: list.length },
      }] : [],
      reason: 'test-provider-snapshot',
    });
    source = { ...source, sourceVersion: result.sourceVersion };
  }
  if (typeof db.seedRowCursorRegistry === 'function') {
    db.seedRowCursorRegistry({ sourceIds: [canonicalSessionId], statFiles: false });
  }
  return { ...result, length: list.length, canonicalSessionId, sourceId };
}

function importConversationFixture(db, payload = {}) {
  const sessionId = String(payload.session_id || payload.agent_session_id || payload.ctm_session_id || '').trim();
  if (!sessionId) throw new Error('session_id is required');
  if (typeof db.projectSessionMetadata === 'function') db.projectSessionMetadata(payload);
  return replaceConversationFixture(db, sessionId, payload.messages || [], {
    canonicalSessionId: payload.ctm_session_id || undefined,
    logicalSessionKey: payload.logical_session_key || sessionId,
  });
}

function appendConversationFixture(db, sessionId, messages, options = {}) {
  const current = db.getSessionMessagesArray(_canonicalSessionId(db, sessionId));
  return replaceConversationFixture(db, sessionId, [...current, ...(Array.isArray(messages) ? messages : [])], options);
}

module.exports = {
  appendConversationFixture,
  importConversationFixture,
  replaceConversationFixture,
};
