// @a4-section session-messages-page/part-02 -- moved verbatim from ../session-messages-page.js (V lines 777-1619) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let HISTORY_VIEW_OBSERVATION_SCOPE, MEMDA_HISTORY_OBSERVATION_FIELDS, MEMDA_HISTORY_VIEW, NAMESPACE_READ_FAILED,
  _decodeMemdaHistoryCursorLane, _decodeMemdaHistoryV2Cursor, _encodeMemdaHistoryV2Cursor, _hasV2PlacementTable,
  _legacyCoversReadableV2, _legacyMaxTimestampMs, _legacyMemdaTotal, _memdaCutoverState, _memdaImportGap,
  _memdaImportProgress, _memdaNewestRowUuid, _sessionMessagesRead, _staleV2HistoryCursor, _useV2History,
  _v2HistoryMessage, _v2HistoryRows, _v2MaxTimestampMs, _v2MessagesTurnPage, _v2RowToMessage, _v2Total,
  captureHistoryReaderContext, createMemdaHistorySourceSelection, createStreamingByteBound,
  decodeMemdaHistoryCursor, deriveSetupOwners, encodeMemdaHistoryCursor, errorSink, isTurnStart,
  memdaCursorExpiredReply, memdaReplyCursorStale, providerMessageDigestFor, readHistoryViewProof,
  v2ProjectionSnapshotWhenS2Absent, withMemdaHistoryReadSnapshot;
srv.$mirrors({
  HISTORY_VIEW_OBSERVATION_SCOPE: (v) => { HISTORY_VIEW_OBSERVATION_SCOPE = v; },
  MEMDA_HISTORY_OBSERVATION_FIELDS: (v) => { MEMDA_HISTORY_OBSERVATION_FIELDS = v; },
  MEMDA_HISTORY_VIEW: (v) => { MEMDA_HISTORY_VIEW = v; },
  NAMESPACE_READ_FAILED: (v) => { NAMESPACE_READ_FAILED = v; },
  _decodeMemdaHistoryCursorLane: (v) => { _decodeMemdaHistoryCursorLane = v; },
  _decodeMemdaHistoryV2Cursor: (v) => { _decodeMemdaHistoryV2Cursor = v; },
  _encodeMemdaHistoryV2Cursor: (v) => { _encodeMemdaHistoryV2Cursor = v; },
  _hasV2PlacementTable: (v) => { _hasV2PlacementTable = v; },
  _legacyCoversReadableV2: (v) => { _legacyCoversReadableV2 = v; },
  _legacyMaxTimestampMs: (v) => { _legacyMaxTimestampMs = v; },
  _legacyMemdaTotal: (v) => { _legacyMemdaTotal = v; }, _memdaCutoverState: (v) => { _memdaCutoverState = v; },
  _memdaImportGap: (v) => { _memdaImportGap = v; }, _memdaImportProgress: (v) => { _memdaImportProgress = v; },
  _memdaNewestRowUuid: (v) => { _memdaNewestRowUuid = v; },
  _sessionMessagesRead: (v) => { _sessionMessagesRead = v; },
  _staleV2HistoryCursor: (v) => { _staleV2HistoryCursor = v; }, _useV2History: (v) => { _useV2History = v; },
  _v2HistoryMessage: (v) => { _v2HistoryMessage = v; }, _v2HistoryRows: (v) => { _v2HistoryRows = v; },
  _v2MaxTimestampMs: (v) => { _v2MaxTimestampMs = v; },
  _v2MessagesTurnPage: (v) => { _v2MessagesTurnPage = v; }, _v2RowToMessage: (v) => { _v2RowToMessage = v; },
  _v2Total: (v) => { _v2Total = v; }, captureHistoryReaderContext: (v) => { captureHistoryReaderContext = v; },
  createMemdaHistorySourceSelection: (v) => { createMemdaHistorySourceSelection = v; },
  createStreamingByteBound: (v) => { createStreamingByteBound = v; },
  decodeMemdaHistoryCursor: (v) => { decodeMemdaHistoryCursor = v; },
  deriveSetupOwners: (v) => { deriveSetupOwners = v; },
  encodeMemdaHistoryCursor: (v) => { encodeMemdaHistoryCursor = v; }, errorSink: (v) => { errorSink = v; },
  isTurnStart: (v) => { isTurnStart = v; }, memdaCursorExpiredReply: (v) => { memdaCursorExpiredReply = v; },
  memdaReplyCursorStale: (v) => { memdaReplyCursorStale = v; },
  providerMessageDigestFor: (v) => { providerMessageDigestFor = v; },
  readHistoryViewProof: (v) => { readHistoryViewProof = v; },
  v2ProjectionSnapshotWhenS2Absent: (v) => { v2ProjectionSnapshotWhenS2Absent = v; },
  withMemdaHistoryReadSnapshot: (v) => { withMemdaHistoryReadSnapshot = v; },
});
// @a4-prelude-end

// Bounded Memda history page over the clean-room durable text store. Cursors bind to the
// activated per-session generation, so a rebuild can never splice two different source proofs.
function getMemdaHistoryWindowV2(d, {
  sessionId,
  offset = 0,
  limit = 60,
  before = '',
  afterCursor = '',
  around = '',
  generation = 0,
  authoritative = false,
  sourceAuthority = 'v2-partial',
} = {}) {
  const id = String(sessionId || '').trim();
  if (!id) throw new TypeError('sessionId is required');
  const total = _v2Total(d, id);
  const lim = Math.max(1, Math.min(1000, Number(limit) || 60));
  const gen = Math.max(0, Number(generation) || 0);
  let start = Math.max(0, total - Math.max(0, Number(offset) || 0) - lim);
  let end = Math.max(0, total - Math.max(0, Number(offset) || 0));
  let cursor = null;
  let mode = 'latest';
  if (before || afterCursor) {
    cursor = _decodeMemdaHistoryV2Cursor(before || afterCursor);
    if (!cursor || cursor.sessionId !== id || cursor.generation !== gen) {
      return _staleV2HistoryCursor(d, id, { total, generation: gen, authoritative, sourceAuthority, cursor });
    }
    const rank = Number(d.prepare(`SELECT COUNT(*) AS n
      FROM conversation_item_placement_v2
      WHERE session_id=? AND visible=1
        AND (position_key < ? OR (position_key=? AND stable_key < ?))`
    ).get(id, cursor.positionKey, cursor.positionKey, cursor.stableKey)?.n || 0);
    if (before) {
      end = rank;
      start = Math.max(0, end - lim);
      mode = 'before';
    } else {
      start = Math.min(total, rank + 1);
      end = Math.min(total, start + lim);
      mode = 'after';
    }
  } else if (around) {
    const aroundKey = String(around);
    let anchor = d.prepare(`SELECT position_key,stable_key
      FROM conversation_item_placement_v2
      WHERE session_id=? AND stable_key=? AND visible=1`).get(id, aroundKey);
    if (!anchor) {
      // A client that last rendered this session before the v2 cutover activated holds a
      // legacy message_uuid (providerMessageId) identity, not the v2 stable_key -- the v2 item
      // store never persists that raw id, only its sha256 digest (provider_message_digest,
      // set at commit time from providerMessageId -- lib/conversation-store-v2.js). Try that
      // translation before declaring the anchor missing.
      const digest = providerMessageDigestFor(aroundKey);
      anchor = d.prepare(`SELECT p.position_key, p.stable_key
        FROM conversation_item_placement_v2 p
        JOIN conversation_text_items_v2 i ON i.session_id=p.session_id AND i.stable_key=p.stable_key
        WHERE p.session_id=? AND p.visible=1 AND i.provider_message_digest=? LIMIT 1`
      ).get(id, digest);
    }
    if (!anchor) {
      return _staleV2HistoryCursor(d, id, {
        total,
        generation: gen,
        authoritative,
        sourceAuthority,
        cursor: { stableKey: aroundKey },
        reason: 'anchor_missing',
      });
    }
    const rank = Number(d.prepare(`SELECT COUNT(*) AS n
      FROM conversation_item_placement_v2
      WHERE session_id=? AND visible=1
        AND (position_key < ? OR (position_key=? AND stable_key < ?))`
    ).get(id, anchor.position_key, anchor.position_key, anchor.stable_key)?.n || 0);
    start = Math.max(0, Math.min(Math.max(0, total - lim), rank - Math.floor(lim / 2)));
    end = Math.min(total, start + lim);
    mode = 'around';
  }
  const rows = _v2HistoryRows(d, id, { start, take: Math.max(0, end - start) });
  const messages = rows.map((row, index) => _v2HistoryMessage(row, start + index));
  deriveSetupOwners(messages);
  const hasMore = start > 0;
  const hasMoreNewer = end < total;
  const cursorFor = (row) => row ? _encodeMemdaHistoryV2Cursor({
    sessionId: id,
    generation: gen,
    positionKey: row.position_key,
    stableKey: row.stable_key,
  }) : null;
  const promptRows = d.prepare(`SELECT i.stable_key,i.text,i.created_at_ms,p.position_key
    FROM conversation_text_items_v2 i
    JOIN conversation_item_placement_v2 p
      ON p.session_id=i.session_id AND p.stable_key=i.stable_key
    WHERE i.session_id=? AND p.visible=1 AND i.kind='user_prompt' AND i.provenance='human'
    ORDER BY p.position_key,i.stable_key`).all(id);
  const promptEntries = promptRows.map((row) => {
    const historyIndex = Number(d.prepare(`SELECT COUNT(*) AS n
      FROM conversation_item_placement_v2
      WHERE session_id=? AND visible=1
        AND (position_key < ? OR (position_key=? AND stable_key < ?))`
    ).get(id, row.position_key, row.position_key, row.stable_key)?.n || 0);
    return {
      historyIndex,
      historyRowUuid: String(row.stable_key),
      content: row.text.length > 2000 ? row.text.slice(0, 2000) : row.text,
      timestamp: Number(row.created_at_ms) > 0 ? new Date(Number(row.created_at_ms)).toISOString() : '',
    };
  });
  const first = rows[0] || null;
  const last = rows[rows.length - 1] || null;
  // One epoch space for every lane: the cutover's import_generation is not one the others speak.
  const projectionSnapshot = _memdaProjectionSnapshot(total);
  return {
    messages,
    total,
    hasMore,
    offset: Math.max(0, total - end),
    windowStart: start,
    windowEnd: end,
    promptEntries,
    promptCount: promptEntries.length,
    olderCursor: hasMore ? cursorFor(first) : null,
    newerCursor: hasMoreNewer ? cursorFor(last) : null,
    hasMoreNewer,
    firstMessageIndex: first ? start : null,
    lastMessageIndex: last ? end - 1 : null,
    cursorStale: false,
    error: '',
    authoritative,
    sourceAuthority,
    generation: gen,
    mode,
    projection: {
      ...projectionSnapshot,
      status: authoritative ? projectionSnapshot.status : 'migrating',
      stale: !authoritative,
    },
    importGap: _memdaImportGap(d, id),
  };
}

// Selects one readable source per session. This is independent from the global v2 flag: once a
// Memda session activates there is no legacy downgrade path.
// getLegacyWindow is unreachable by construction --
// createMemdaHistorySourceSelection only calls it when legacyTotal(d, sessionId) > 0 or
// legacyCoversReadableV2 says the legacy store covers v2, and _legacyMemdaTotal always
// returns 0 now (the legacy row store is gone), which makes legacyCoversReadableV2
// refuse coverage too (`legacyTotal <= 0` short-circuits to `false`). The stub below
// exists only so a future regression in that selection logic degrades to an honest
// empty page instead of calling a deleted legacy reader.
function _unreachableLegacyWindow() {
  return { messages: [], total: 0, hasMore: false, hasMoreNewer: false, cursorStale: false, error: '' };
}

let getSelectedMemdaHistoryWindow; srv.$step(() => { (getSelectedMemdaHistoryWindow = createMemdaHistorySourceSelection({
  cutoverState: _memdaCutoverState,
  v2Total: _v2Total,
  legacyTotal: _legacyMemdaTotal,
  importProgress: _memdaImportProgress,
  legacyCoversReadableV2: _legacyCoversReadableV2,
  legacyMaxTimestampMs: _legacyMaxTimestampMs,
  v2MaxTimestampMs: _v2MaxTimestampMs,
  getLegacyWindow: _unreachableLegacyWindow,
  getV2Window: getMemdaHistoryWindowV2,
  decodeCursorLane: _decodeMemdaHistoryCursorLane,
})); }, 'const');

function _sourceHistoryIdentity(message, index) {
  const metadata = message?.metadata && typeof message.metadata === 'object' ? message.metadata : {};
  const explicit = String(
    message?.historyRowUuid
    || message?.message_uuid
    || message?.uuid
    || message?.messageId
    || metadata.uuid
    || metadata.messageUuid
    || metadata.message_uuid
    || metadata.sourceKey
    || metadata.source_key
    || metadata.providerEventId
    || metadata.provider_event_id
    || ''
  ).trim();
  if (explicit) return explicit;
  const sourceOrdinal = Number(metadata.memdaSourceOrdinal);
  return `memda-source:${Number.isInteger(sourceOrdinal) && sourceOrdinal >= 0 ? sourceOrdinal : index}`;
}

// Cursor-compatible windowing for the cold JSONL path. A first response can be
// served before its row projection finishes; its epoch-0 cursor must therefore
// remain resolvable both against this source array and against the subsequently
// admitted dense row store. UUID-less source rows use the same source ordinal
// identity that memdaHistoryForReview/_stableMessageUuid persist.
function getMemdaSourceHistoryWindow(history, {
  sessionId,
  offset = 0,
  limit = 60,
  before = '',
  afterCursor = '',
  around = '',
} = {}) {
  const rows = Array.isArray(history) ? history : [];
  const total = rows.length;
  const lim = Math.max(1, Math.min(1000, Number(limit) || 60));
  let end = Math.max(0, total - Math.max(0, Number(offset) || 0));
  const resolveSourceCursor = (encoded) => {
    const cursor = decodeMemdaHistoryCursor(encoded);
    if (!cursor || cursor.sessionId !== String(sessionId || '') || cursor.projectionEpoch !== 0) {
      return null;
    }
    const index = rows.findIndex((message, rowIndex) => (
      _sourceHistoryIdentity(message, rowIndex) === cursor.beforeMessageUuid
    ));
    return index < 0 ? null : { cursor, index };
  };
  if (around) {
    const anchor = rows.findIndex((message, index) => (
      _sourceHistoryIdentity(message, index) === String(around)
    ));
    if (anchor < 0) {
      return {
        messages: [], total, hasMore: total > 0, hasMoreNewer: false,
        offset: 0, windowStart: total, windowEnd: total,
        olderCursor: null, newerCursor: null, firstMessageIndex: null, lastMessageIndex: null,
        cursorStale: true, error: 'cursor_stale',
      };
    }
    const startAround = Math.max(0, Math.min(Math.max(0, total - lim), anchor - Math.floor(lim / 2)));
    end = Math.min(total, startAround + lim);
  } else if (afterCursor) {
    const resolved = resolveSourceCursor(afterCursor);
    if (!resolved) {
      return {
        messages: [], total, hasMore: total > 0, hasMoreNewer: false,
        offset: 0, windowStart: total, windowEnd: total,
        olderCursor: null, newerCursor: null, firstMessageIndex: null, lastMessageIndex: null,
        cursorStale: true, error: 'cursor_stale',
      };
    }
    end = Math.min(total, resolved.index + 1 + lim);
    const newerStart = resolved.index + 1;
    const selected = rows.slice(newerStart, end);
    const messages = selected.map((message, index) => ({
      ...message,
      historyRowUuid: _sourceHistoryIdentity(message, newerStart + index),
      historyIndex: newerStart + index,
      messageIndex: newerStart + index,
    }));
    const hasMoreNewer = end < total;
    return {
      messages,
      total,
      hasMore: newerStart > 0,
      hasMoreNewer,
      offset: Math.max(0, total - end),
      windowStart: newerStart,
      windowEnd: end,
      olderCursor: newerStart > 0 && messages.length
        ? encodeMemdaHistoryCursor({ v: 1, s: String(sessionId || ''), u: messages[0].historyRowUuid, e: 0 })
        : null,
      newerCursor: hasMoreNewer && messages.length
        ? encodeMemdaHistoryCursor({ v: 1, s: String(sessionId || ''), u: messages.at(-1).historyRowUuid, e: 0 })
        : null,
      firstMessageIndex: messages.length ? newerStart : null,
      lastMessageIndex: messages.length ? end - 1 : null,
      cursorStale: false,
      error: '',
    };
  } else if (before) {
    const resolved = resolveSourceCursor(before);
    if (!resolved) {
      return {
        messages: [], total, hasMore: total > 0, hasMoreNewer: false,
        offset: 0, windowStart: total, windowEnd: total,
        olderCursor: null, newerCursor: null, firstMessageIndex: null, lastMessageIndex: null,
        cursorStale: true, error: 'cursor_stale',
      };
    }
    end = resolved.index;
  }
  const start = Math.max(0, end - lim);
  const messages = rows.slice(start, end).map((message, index) => ({
    ...message,
    // Carry the exact cursor identity onto the wire row. UUID-less cold-source
    // pages otherwise paginate correctly but cannot participate in durable DOM
    // anchor restoration or identity-aware prepend deduplication.
    historyRowUuid: _sourceHistoryIdentity(message, start + index),
    historyIndex: start + index,
    messageIndex: start + index,
  }));
  const hasMore = start > 0;
  const hasMoreNewer = end < total;
  return {
    messages,
    total,
    hasMore,
    offset: Math.max(0, total - end),
    windowStart: start,
    windowEnd: end,
    olderCursor: hasMore && messages.length
      ? encodeMemdaHistoryCursor({
        v: 1,
        s: String(sessionId || ''),
        u: _sourceHistoryIdentity(messages[0], start),
        e: 0,
      })
      : null,
    newerCursor: hasMoreNewer && messages.length
      ? encodeMemdaHistoryCursor({
        v: 1,
        s: String(sessionId || ''),
        u: messages[messages.length - 1].historyRowUuid,
        e: 0,
      })
      : null,
    hasMoreNewer,
    firstMessageIndex: messages.length ? start : null,
    lastMessageIndex: messages.length ? end - 1 : null,
    cursorStale: false,
    error: '',
  };
}

// Keep the wire-only pagination contract in one pure helper so cold-source and
// admitted-row responses cannot accidentally omit cursor or projection fields.
function memdaHistoryPageFields(extra = {}) {
  const fields = {};
  if (typeof extra.olderCursor === 'string' || extra.olderCursor === null) {
    fields.olderCursor = extra.olderCursor;
  }
  if (typeof extra.newerCursor === 'string' || extra.newerCursor === null) {
    fields.newerCursor = extra.newerCursor;
  }
  if (extra.hasMoreNewer !== undefined) fields.hasMoreNewer = extra.hasMoreNewer === true;
  if (extra.windowStart !== undefined && Number.isFinite(Number(extra.windowStart))) {
    fields.windowStart = Number(extra.windowStart);
  }
  if (extra.windowEnd !== undefined && Number.isFinite(Number(extra.windowEnd))) {
    fields.windowEnd = Number(extra.windowEnd);
  }
  if (extra.firstMessageIndex === null) {
    fields.firstMessageIndex = null;
  } else if (extra.firstMessageIndex !== undefined && Number.isFinite(Number(extra.firstMessageIndex))) {
    fields.firstMessageIndex = Number(extra.firstMessageIndex);
  }
  if (extra.lastMessageIndex === null) {
    fields.lastMessageIndex = null;
  } else if (extra.lastMessageIndex !== undefined && Number.isFinite(Number(extra.lastMessageIndex))) {
    fields.lastMessageIndex = Number(extra.lastMessageIndex);
  }
  if (extra.cursorStale === true) fields.cursorStale = true;
  if (extra.projection && typeof extra.projection === 'object') fields.projection = extra.projection;
  if (extra.error) fields.error = String(extra.error);
  // The cursor_expired contract (expiredReason/resume/epochAdvanced)
  // never reached the wire -- _sendMemdaSessionHistory puts these into `extra`, but this
  // whitelist dropped them, so the client never saw msg.resume and fell back to the legacy
  // "history may be incomplete" 30s auto-retry path instead of resuming.
  if (typeof extra.expiredReason === 'string' && extra.expiredReason) {
    fields.expiredReason = extra.expiredReason;
  }
  if (extra.resume && typeof extra.resume === 'object') fields.resume = extra.resume;
  if (extra.epochAdvanced === true) fields.epochAdvanced = true;
  // Carry the honest-fallback import-progress marker (set by
  // getSelectedMemdaHistoryWindow when the cutover row is not 'active') through to the client
  // payload — null/undefined means "fully imported or no migration concept for this session".
  if (extra.importProgress && typeof extra.importProgress === 'object') {
    fields.importProgress = extra.importProgress;
  }
  // The producer's FOUR own conditional observation properties pass through
  // verbatim — an own null stays null (an unqualified namespace is not an absent field), an
  // absent/inherited/request-side lookalike never passes, and no other property is read or copied.
  // This helper stays a pure wire mapping, never a second schema validator.
  for (const field of MEMDA_HISTORY_OBSERVATION_FIELDS) {
    if (Object.hasOwn(extra, field)) fields[field] = extra[field];
  }
  return fields;
}

// --- The Memda history PAGE producer . The content readers below (getSelectedMemdaHistoryWindow / getMemdaHistoryDelta) and the
// optional persisted-namespace getter (lib/history-view-proof-reader.js) each run their own SQL, so
// a caller that wants both currently has to own the snapshot itself. This ONE concrete entry point
// owns exactly ONE existing withMemdaHistoryReadSnapshot around the content read AND the optional
// namespace read, on the same handle — one response, one set of SQLite bytes.
//
// optional THIRD argument is the caller's immutable bootstrap identity ({ serverBootId })
// captured through the existing lib/read-pool-history-context.js leaf exactly ONCE and before any
// SQL — never from a payload/status/diagnostic field, a requested proof or an
// inherited/accessor lookalike. A missing/invalid third argument keeps the EXACT old page and
// prepares no identity SQL.
//
// The observation is persisted-namespace SYNTAX for the bytes actually read — never source
// completeness, resident continuity, authorization or continuation permission. It adds ONE own
// conditional field after an eligible page exists and changes no existing
// authority/status/cursor/lifecycle value: `historyViewProof` (the frozen eight-scalar DTO, or null
// for a missing/transitional namespace) on a served page, `resumeHistoryViewProof` on an existing
// cursor/watermark expiry target.
//
// Only a page this producer actually served content for is observed: a non-miss object carrying a
// messages array whose sourceAuthority is this module's own v2/v2-partial vocabulary. Legacy,
// structured-projection, migration_pending and raw arrays are deliberately NOT annotated — their
// labels are never promoted into namespace syntax, and an unobserved page keeps its exact old shape.
function _memdaHistoryPageObservable(page) {
  if (!page || typeof page !== 'object' || Array.isArray(page)) return false;
  if (page.__miss) return false;
  if (!Array.isArray(page.messages)) return false;
  return page.sourceAuthority === 'v2' || page.sourceAuthority === 'v2-partial';
}

// Built ONCE from the captured boot, the producer's own trimmed session id and the constant view;
// the getter reads it back only through own data descriptors. A blank session id names no namespace.
function _memdaHistoryGetterReaderContext(readerBootId, sessionId) {
  if (!readerBootId || !/\S/.test(sessionId)) return null;
  return Object.freeze({
    serverBootId: readerBootId.serverBootId, canonicalSessionId: sessionId, view: MEMDA_HISTORY_VIEW,
  });
}

// Compose the OPTIONAL namespace getter with the page the content reader produced: same handle, same
// caller-owned snapshot, and only AFTER an eligible page exists. The page, its status, its content
// and its cursors are never altered — it only gains one own conditional field.
function _observeMemdaHistoryView(db, page, readerContext) {
  if (!readerContext || !_memdaHistoryPageObservable(page)) return page;
  const stale = memdaReplyCursorStale(page);
  const field = stale ? 'resumeHistoryViewProof' : 'historyViewProof';
  const errorField = stale ? 'resumeHistoryViewProofError' : 'historyViewProofError';
  let proof;
  try {
    proof = readHistoryViewProof(db, readerContext).proof;
  } catch (error) {
    // The optional getter is the ONLY failure absorbed here, and only while the caller's snapshot is
    // still live. A snapshot that is already gone is not an observation outcome: rethrow the SAME
    // Error unchanged, never reopen a transaction, and never let a later owned COMMIT replace it.
    // The ORIGINAL error goes to this module's existing sink; no raw fault text becomes public.
    if (db.inTransaction !== true) throw error;
    errorSink.report(HISTORY_VIEW_OBSERVATION_SCOPE, error);
    page[field] = null;
    page[errorField] = NAMESPACE_READ_FAILED;
    return page;
  }
  page[field] = proof;
  return page;
}

// ONE existing deferred/borrowed snapshot around the content read AND the optional namespace read.
// The generic wrapper keeps its (db, options) signature — the reader context travels inside the
// options object — and the caller's own transaction is never reopened, rolled back or replaced.
let _getMemdaHistoryPageSnapshot; srv.$step(() => { (_getMemdaHistoryPageSnapshot = withMemdaHistoryReadSnapshot((db, { readerOptions, readerContext }) => (
  _observeMemdaHistoryView(
    db,
    readerOptions.after
      ? getMemdaHistoryDelta(db, readerOptions)
      : getSelectedMemdaHistoryWindow(db, readerOptions),
    readerContext,
  )
))); }, 'const');

// Concrete read-pool/in-process entry. `options` is copied, with its actual trimmed sessionId,
// BEFORE any SQL, so a caller that mutates its own object during the read cannot move this page or
// its proof. Content/read errors keep the readers' unchanged old throw path (including the
// required-session TypeError). Adds no allocator, validator, counter, flag, schema or API route.
function getMemdaHistoryPage(db, options = {}, historyReaderContext = null) {
  const readerBootId = captureHistoryReaderContext(historyReaderContext);
  const sessionId = String(options?.sessionId || '').trim();
  return _getMemdaHistoryPageSnapshot(db, {
    readerOptions: { ...options, sessionId },
    readerContext: _memdaHistoryGetterReaderContext(readerBootId, sessionId),
  });
}

// v2ProjectionSnapshotWhenS2Absent's null branch (a
// live legacy row table) can no longer trigger -- v23 dropped the table and
// db.js refuses its DDL -- so the manifest/generation/ordering-epoch revalidation and
// inline-repair machinery this function used to fall back to is unreachable. v2 sessions
// have no projection manifest to go stale; an empty v2 store is simply an empty session.
function _memdaProjectionSnapshot(total) {
  return v2ProjectionSnapshotWhenS2Absent(total);
}

// getMemdaHistoryDelta (append-mode reads, the row-store watermark refetch
// a client's conversation-updated push triggers mid-turn) used to reply with NO sourceAuthority/
// authoritative/catchingUp fields at all -- unlike createMemdaHistorySourceSelection's full-window
// reply (memda-history-source-selection.js), which stamps exactly this authority contract. Without
// it, _memdaRowHistoryForCtmId's early-return branch (server.js) never recognized an
// append-mode delta as self-proving and fell through to the legacy row/file-size gates, which
// false-positive 'freshness_gate' on a growing jsonl during any running turn. Mirror the wrapper's
// field names and precedence verbatim so both paths share one cutover-authority contract.
function _memdaDeltaCutoverAuthorityFields(d, sessionId) {
  const cutover = _memdaCutoverState(d, sessionId);
  const state = String(cutover?.state || 'legacy');
  const generation = Math.max(0, Number(cutover?.import_generation || 0));
  if (state === 'active') {
    // Mirror createMemdaHistorySourceSelection's active branch, whose default stamp is 'v2' -- NOT
    // 'structured-projection' (granted only for a rich projection proven to cover the exact cursor,
    // which a bounded delta never proves). catchUpKind() classifies only 'v2'/'v2-partial', so the
    // wrong stamp made server.js serve a provably LAGGING delta as settled instead of catching up.
    return {
      authoritative: true,
      sourceAuthority: 'v2',
      generation,
      catchingUp: false,
      degraded: false,
      migrationReason: '',
    };
  }
  return {
    authoritative: true,
    sourceAuthority: 'legacy',
    generation,
    catchingUp: state !== 'legacy',
    degraded: false,
    migrationReason: state === 'legacy' ? '' : `v2_cutover_${state}`,
  };
}

// The reason defaults to 'anchor_missing' (no watermark supplied, or the row it names is
// gone) -- the caller passes 'projection_invalid' or 'ordering_changed' explicitly for those.
function _staleMemdaWatermarkResponse(total, projection, authorityFields, reason = 'anchor_missing', newestKey = '') {
  return {
    ...memdaCursorExpiredReply({ total, projection, reason, newestKey, authorityFields }),
  };
}

// The legacy message_uuid anchor was retired entirely, so
// this is now the ONLY anchor lookup
// getMemdaHistoryDelta does. A v2/structured-projection window stamps every message with
// historyRowUuid = stable_key (_v2HistoryMessage), so the client's remembered `after`
// watermark IS a conversation_item_placement_v2 stable_key.
// Reshape getMemdaHistoryWindowV2's forward page into the delta contract instead of adding a
// second read path or a new module.
function _memdaHistoryDeltaFromV2Anchor(d, sessionId, v2Anchor, {
  limit, projection, expectedEpoch, authorityFields, total,
}) {
  const cursor = _encodeMemdaHistoryV2Cursor({
    sessionId,
    generation: authorityFields.generation,
    positionKey: v2Anchor.position_key,
    stableKey: v2Anchor.stable_key,
  });
  // An empty encoded cursor is not a valid anchor -- guard it explicitly
  // rather than let it fall through to getMemdaHistoryWindowV2's `mode:'latest'` branch
  // (no `before`/`afterCursor` means "give me the tail"), which would ship the tail window as
  // an 'append' delta the client merges additively.
  if (!cursor) {
    return _staleMemdaWatermarkResponse(
      total, projection, authorityFields, 'anchor_missing', _memdaNewestRowUuid(d, sessionId));
  }
  const v2Page = getMemdaHistoryWindowV2(d, {
    sessionId,
    afterCursor: cursor,
    generation: authorityFields.generation,
    limit,
    authoritative: authorityFields.authoritative,
    sourceAuthority: authorityFields.sourceAuthority,
  });
  // getMemdaHistoryWindowV2's own cursor/generation refusal (_staleV2HistoryCursor) must
  // not be relabelled a healthy served append -- that is precisely the "zero-row reply stamped
  // healthy" failure these guards exist to abolish.
  if (v2Page.cursorStale === true) {
    return _staleMemdaWatermarkResponse(
      total, projection, authorityFields, 'generation_changed', _memdaNewestRowUuid(d, sessionId));
  }
  // Role alone is NOT the equivalent predicate
  // any more -- a non-human user row (context_note: skill_load/subagent/task_notification/...)
  // is ALSO role:'user' now. `kind==='user_prompt'` alone is not enough either: admission
  // enforces provenance==='human' for a REAL prompt, but a defense-in-depth caller must apply
  // the exact same byte-identical predicate everywhere rather than assume the invariant already
  // holds upstream -- so this uses isTurnStart(message) itself (kind==='user_prompt' &&
  // provenance==='human'), the same helper every other turn-start/prompt-index check in this
  // codebase calls, instead of re-deriving a partial copy of its condition.
  const promptEntries = v2Page.messages
    .filter((message) => isTurnStart(message))
    .map((message) => {
      const content = String(message.text || '');
      return {
        historyIndex: message.historyIndex,
        content: content.length > 2000 ? content.slice(0, 2000) : content,
        timestamp: message.timestamp || 0,
      };
    });
  return {
    messages: v2Page.messages,
    total: v2Page.total,
    mode: 'append',
    watermarkStale: false,
    epochAdvanced: expectedEpoch > 0 && projection.epoch !== expectedEpoch,
    hasMoreNewer: v2Page.hasMoreNewer === true,
    newerRemaining: v2Page.hasMoreNewer === true ? Math.max(0, v2Page.total - v2Page.windowEnd) : 0,
    promptEntries,
    promptCountDelta: promptEntries.length,
    firstMessageIndex: v2Page.firstMessageIndex,
    lastMessageIndex: v2Page.lastMessageIndex,
    projection,
    ...authorityFields,
  };
}

// Bounded forward delta for a client that still owns a previously rendered tail.
// The fence used to refuse on ANY projection-epoch mismatch, BEFORE ever resolving the
// watermark anchor -- so every mid-turn import (which bumps the manifest epoch on every write)
// turned a real, servable append into a zero-row 'watermark_stale' reply. Resolve the anchor
// FIRST; a differing projectionEpoch alone is never a refusal (epochAdvanced tells the caller
// instead). The only real refusals are: an invalid projection, a missing/unresolvable anchor,
// or (only when the caller supplies one) an ordering-epoch change, which fences identity/order
// rewrites a plain epoch bump does not represent.
// The legacy message_uuid/message_index anchor lookup
// this used to try first is gone — v2's placement stable_key is the only identity space a
// watermark can resolve against now.
function getMemdaHistoryDelta(d, {
  sessionId,
  after = '',
  projectionEpoch = 0,
  orderingEpoch = 0,
  limit = 60,
} = {}) {
  const total = _v2Total(d, sessionId);
  const projection = _memdaProjectionSnapshot(total);
  const expectedEpoch = Math.max(0, Number(projectionEpoch) || 0);
  const expectedOrderingEpoch = Math.max(0, Number(orderingEpoch) || 0);
  const watermark = String(after || '').trim();
  const lim = Math.max(1, Math.min(1000, Number(limit) || 60));
  const authorityFields = _memdaDeltaCutoverAuthorityFields(d, sessionId);
  if (projection.valid !== true) {
    return _staleMemdaWatermarkResponse(
      total, projection, authorityFields, 'projection_invalid', _memdaNewestRowUuid(d, sessionId));
  }
  if (!watermark) {
    return _staleMemdaWatermarkResponse(
      total, projection, authorityFields, 'anchor_missing', _memdaNewestRowUuid(d, sessionId));
  }
  const v2Anchor = _hasV2PlacementTable(d)
    ? d.prepare(`SELECT position_key, stable_key FROM conversation_item_placement_v2
        WHERE session_id = ? AND stable_key = ? AND visible = 1`).get(sessionId, watermark)
    : null;
  if (!v2Anchor) {
    return _staleMemdaWatermarkResponse(
      total, projection, authorityFields, 'anchor_missing', _memdaNewestRowUuid(d, sessionId));
  }
  if (expectedOrderingEpoch > 0 && projection.orderingEpoch !== expectedOrderingEpoch) {
    return _staleMemdaWatermarkResponse(
      total, projection, authorityFields, 'ordering_changed', _memdaNewestRowUuid(d, sessionId));
  }
  return _memdaHistoryDeltaFromV2Anchor(d, sessionId, v2Anchor, {
    limit: lim, projection, expectedEpoch, authorityFields, total,
  });
}

// --- Full message array in message_index ASC order (mirrors db.js getSessionMessagesArray
// row path EXACTLY). Shared so the SELECT + row→object map runs identically on the main
// thread (db.js, fallback) AND on the read-pool worker (off-thread), keeping the full
// materialize of a large conversation OFF the loop. Pure read; [] when no row table.
//
// When maxOutputBytes is given (the read-pool worker passes the op's declared byte
// bound), stream via .iterate() and charge the running bound PER row instead of `.all()`ing
// every row into memory up front and checking the total size only after — a large message
// session materialized whole was a prime OOM suspect (see workers/read-pool-worker.js). ---
function getMessagesArray(d, { sessionId, maxOutputBytes } = {}) {
  if (_useV2History(d)) {
    const rows = d.prepare(`
      SELECT i.stable_key,i.turn_id,i.kind,i.provenance,i.text,i.provider,i.model,i.created_at_ms,p.position_key
        FROM conversation_text_items_v2 i
        JOIN conversation_item_placement_v2 p
          ON p.session_id=i.session_id AND p.stable_key=i.stable_key
       WHERE i.session_id=? AND p.visible=1
       ORDER BY p.position_key ASC
    `).all(sessionId).map((row, index) => _v2RowToMessage(row, index, sessionId));
    deriveSetupOwners(rows);
    const bound = createStreamingByteBound('getSessionMessagesArrayV2', maxOutputBytes);
    return bound.enabled ? rows.map((row) => bound.charge(row)) : rows;
  }
  // No v2 store means no history to read.
  return [];
}

function _canonicalConversationRow(d, sessionId) {
  const columns = `
    a.agent_session_id, a.ctm_session_id,
    COALESCE(NULLIF(a.project_path, ''), NULLIF(c.project_path, ''), c.cwd, '') AS project_path,
    COALESCE(NULLIF(c.title, ''), NULLIF(a.title, ''), NULLIF(a.first_message, ''), '') AS title,
    a.first_message, a.last_user_content, a.first_assistant_text, a.rename_name,
    a.git_branch, a.user_msg_count, a.file_size,
    COALESCE(NULLIF(a.modified_at, ''), a.updated_at, a.created_at) AS modified_at,
    a.created_at, a.hostname, a.provider, a.model_provider, a.model,
    a.import_parser_version, a.compact_bak_size, a.tokens_total, a.tokens_ctx,
    a.tokens_window, a.tokens_exact, a.tokens_breakdown, a.tokens_updated_at,
    c.created_at AS ctm_created_at`;
  let row = d.prepare(`
    SELECT ${columns}
      FROM agent_sessions a LEFT JOIN ctm_sessions c ON c.id = a.ctm_session_id
     WHERE a.agent_session_id = ? LIMIT 1
  `).get(sessionId);
  if (row) return row;
  row = d.prepare(`
    SELECT ${columns}
      FROM agent_sessions a LEFT JOIN ctm_sessions c ON c.id = a.ctm_session_id
     WHERE a.ctm_session_id = ?
     ORDER BY COALESCE(NULLIF(a.modified_at, ''), a.updated_at, a.created_at) DESC
     LIMIT 1
  `).get(sessionId);
  return row || null;
}

// One worker-owned read for the legacy /api/conversations/:id response.
// `maxOutputBytes` is threaded into getMessagesArray so the read-pool worker's declared
// byte bound (createStreamingByteBound) engages here exactly as it does for the sibling
// getSessionMessagesArray op — WITHOUT it, a giant session's rows are materialized fully and
// JSON.stringify'd unbounded, which could OOM (FATAL, whole-process abort) the read-pool
// worker during a cold-boot restore storm. With the bound, an oversized read throws
// CTM_READ_POOL_OUTPUT_TOO_LARGE and the caller falls back to the main thread (which has room),
// instead of hard-crashing the worker.
function getCanonicalConversation(d, { sessionId, maxOutputBytes } = {}) {
  const id = String(sessionId || '').trim();
  if (!id) return null;
  const row = _canonicalConversationRow(d, id);
  if (!row) return null;
  const ownerId = row.ctm_session_id || id;
  let messages = getMessagesArray(d, { sessionId: ownerId, maxOutputBytes });
  if (messages.length === 0 && ownerId !== id) messages = getMessagesArray(d, { sessionId: id, maxOutputBytes });
  let users = 0;
  let assistants = 0;
  let lastMessageAt = '';
  for (const message of messages) {
    if (message?.role === 'user') users += 1;
    else if (message?.role === 'assistant') assistants += 1;
    const timestamp = String(message?.timestamp || '');
    if (timestamp > lastMessageAt) lastMessageAt = timestamp;
  }
  return {
    id: null,
    ctm_session_id: ownerId,
    session_id: id,
    project_path: row.project_path || '',
    messages: JSON.stringify(messages),
    user_msg_count: users || Number(row.user_msg_count || 0) || 0,
    assistant_msg_count: assistants,
    title: row.title || '',
    first_message: row.first_message || '',
    last_user_content: row.last_user_content || '',
    first_assistant_text: row.first_assistant_text || '',
    rename_name: row.rename_name || '',
    git_branch: row.git_branch || '',
    file_size: Number(row.file_size || 0) || 0,
    session_created_at: row.ctm_created_at || row.created_at || '',
    last_message_at: lastMessageAt || row.modified_at || '',
    imported_at: row.modified_at || '',
    hostname: row.hostname || '',
    model_provider: row.model_provider || row.provider || '',
    model_id: row.model || '',
    import_parser_version: Number(row.import_parser_version || 0) || 0,
    compact_bak_size: Number(row.compact_bak_size || 0) || 0,
    tokens_total: row.tokens_total,
    tokens_ctx: row.tokens_ctx,
    tokens_window: row.tokens_window,
    tokens_exact: Number(row.tokens_exact || 0) || 0,
    tokens_breakdown: row.tokens_breakdown || null,
    tokens_updated_at: row.tokens_updated_at || '',
    extracted_source_len: messages.length,
    messages_len: messages.length,
    canonical_rows: 1,
  };
}

// Metadata-only counterpart for read paths that already hold a published row
// cursor. It intentionally does not materialize the full message array.
function getCanonicalConversationMeta(d, { sessionId } = {}) {
  const id = String(sessionId || '').trim();
  if (!id) return null;
  const row = _canonicalConversationRow(d, id);
  if (!row) return null;
  const ownerId = row.ctm_session_id || id;
  return {
    id: null,
    ctm_session_id: ownerId,
    session_id: id,
    project_path: row.project_path || '',
    user_msg_count: Number(row.user_msg_count || 0) || 0,
    title: row.title || '',
    first_message: row.first_message || '',
    last_user_content: row.last_user_content || '',
    first_assistant_text: row.first_assistant_text || '',
    rename_name: row.rename_name || '',
    git_branch: row.git_branch || '',
    file_size: Number(row.file_size || 0) || 0,
    session_created_at: row.ctm_created_at || row.created_at || '',
    last_message_at: row.modified_at || '',
    imported_at: row.modified_at || '',
    hostname: row.hostname || '',
    model_provider: row.model_provider || row.provider || '',
    model_id: row.model || '',
    import_parser_version: Number(row.import_parser_version || 0) || 0,
    compact_bak_size: Number(row.compact_bak_size || 0) || 0,
    tokens_total: row.tokens_total,
    tokens_ctx: row.tokens_ctx,
    tokens_window: row.tokens_window,
    tokens_exact: Number(row.tokens_exact || 0) || 0,
    tokens_breakdown: row.tokens_breakdown || null,
    tokens_updated_at: row.tokens_updated_at || '',
    canonical_rows: 1,
  };
}

// --- Newest-first turn page (mirrors db.js getSessionMessagesTurnPage) ---
// The turn-start predicate is OWNED here (not passed as a function) so the worker needs no
// callback. It is the exact server.js _isSessionMessagesTurnStart logic.
function getMessagesTurnPageWithSelection(d, {
  sessionId, offset = 0, limit = 50, requestedLimit = limit, exactRange = false,
  preferRichProjection = false, expectedRowCount,
} = {}) {
  const selection = _sessionMessagesRead.select(d, {
    sessionId, preferRichProjection, expectedRowCount,
  });
  const includeSelection = preferRichProjection === true
    || Number.isInteger(Number(expectedRowCount));
  if (selection.sourceAuthority === 'v2') {
    return {
      page: _sessionMessagesRead.decorate(
        _v2MessagesTurnPage(d, { sessionId, offset, limit, requestedLimit, exactRange }),
        selection,
        includeSelection,
      ),
      selection,
    };
  }
  // No legacy row store is left to compute turn boundaries from —
  // a row-count mismatch or a database with no v2 store at all is an honest empty page.
  return {
    page: _sessionMessagesRead.decorate({
      messages: [], total: 0, total_messages: selection.total,
      has_more: false, next_offset: Number(offset) || 0,
      page_kind: 'turns', turn_count: 0,
    }, selection, includeSelection),
    selection,
  };
}

function getMessagesTurnPage(d, {
  sessionId, offset = 0, limit = 50, requestedLimit = limit, exactRange = false,
  preferRichProjection = false, expectedRowCount,
} = {}) {
  return getMessagesTurnPageWithSelection(d, {
    sessionId, offset, limit, requestedLimit, exactRange, preferRichProjection, expectedRowCount,
  }).page;
}
// @a4-epilogue-begin
srv.$provide({
  get getMemdaHistoryWindowV2() { return getMemdaHistoryWindowV2; },
  get getSelectedMemdaHistoryWindow() { return getSelectedMemdaHistoryWindow; },
  get getMemdaSourceHistoryWindow() { return getMemdaSourceHistoryWindow; },
  get memdaHistoryPageFields() { return memdaHistoryPageFields; },
  get getMemdaHistoryPage() { return getMemdaHistoryPage; },
  get _memdaProjectionSnapshot() { return _memdaProjectionSnapshot; },
  get getMemdaHistoryDelta() { return getMemdaHistoryDelta; },
  get getMessagesArray() { return getMessagesArray; },
  get getCanonicalConversation() { return getCanonicalConversation; },
  get getCanonicalConversationMeta() { return getCanonicalConversationMeta; },
  get getMessagesTurnPageWithSelection() { return getMessagesTurnPageWithSelection; },
  get getMessagesTurnPage() { return getMessagesTurnPage; },
}, 'fcffffffffff');
}; // @a4-epilogue-end
