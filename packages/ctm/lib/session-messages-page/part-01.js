// @a4-section session-messages-page/part-01 -- moved verbatim from ../session-messages-page.js (V lines 27-776) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let DURABLE_KINDS, _legacyV2Coverage, _memdaProjectionSnapshot, automationField, classifyMemdaRowKind,
  classifyUserProvenance, createErrorSink, createSessionMessagesReadSelection, deriveSetupOwners, presentV2Row;
srv.$mirrors({
  DURABLE_KINDS: (v) => { DURABLE_KINDS = v; }, _legacyV2Coverage: (v) => { _legacyV2Coverage = v; },
  _memdaProjectionSnapshot: (v) => { _memdaProjectionSnapshot = v; },
  automationField: (v) => { automationField = v; }, classifyMemdaRowKind: (v) => { classifyMemdaRowKind = v; },
  classifyUserProvenance: (v) => { classifyUserProvenance = v; },
  createErrorSink: (v) => { createErrorSink = v; },
  createSessionMessagesReadSelection: (v) => { createSessionMessagesReadSelection = v; },
  deriveSetupOwners: (v) => { deriveSetupOwners = v; }, presentV2Row: (v) => { presentV2Row = v; },
});
// @a4-prelude-end
let errorSink; srv.$step(() => { (errorSink = createErrorSink({ name: 'session-messages-page' })); }, 'const');
// Reuse server.js's CTM_CONV_TAIL_TRUTH flag name/default here too —
// this module also runs off-thread (workers/read-pool-worker.js), so it reads process.env directly
// rather than importing server.js's const.
let CTM_CONV_TAIL_TRUTH; srv.$step(() => { (CTM_CONV_TAIL_TRUTH = process.env.CTM_CONV_TAIL_TRUTH !== '0'); }, 'const');
// the ONE view name the
// persisted-namespace observation is stamped with for these pages, the existing error-sink scope the
// optional getter's absorbed fault is reported under, its fixed public marker, and — the single
// source of truth for both the producer and the wire mapping — the FOUR own observation properties.
const MEMDA_HISTORY_VIEW = 'memda-messages-v2';
const HISTORY_VIEW_OBSERVATION_SCOPE = 'history-view-observation';
const NAMESPACE_READ_FAILED = 'namespace_read_failed';
const MEMDA_HISTORY_OBSERVATION_FIELDS = [
  'historyViewProof', 'historyViewProofError', 'resumeHistoryViewProof', 'resumeHistoryViewProofError',
];
// A legacy row's order_key was derived from the commit kernel's provider_order_key
// and, for a client-submitted user prompt, ends with the exact
// same `...:provider:umsg-<uuid4>` tail as conversation_source_manifest.semantic_message_key
// (`user:provider:umsg-<uuid4>`). A row whose message_uuid matches
// conversation_source_manifest.row_uuid shares that tail. Assistant rows
// and legacy-imported rows predating the client-minted id simply don't match and yield ''.
const MEMDA_ROW_MESSAGE_UUID_PATTERN = /(?:^|:)(umsg-[0-9a-f-]{36})$/i;
function _extractRowMessageUuid(orderKey) {
  const match = MEMDA_ROW_MESSAGE_UUID_PATTERN.exec(String(orderKey || ''));
  return match ? match[1] : '';
}

// Fold BOTH the cursor-miss signal (cursorStale/error:'cursor_stale', prepend/around/newer
// pages) and the watermark-miss signal (watermarkStale/error:'watermark_stale', the append/delta
// page — see getMemdaHistoryDelta's _staleMemdaWatermarkResponse) into the ONE field name the
// client's stale-recovery branches key off. Shared by both server.js _sendMemdaSessionHistory
// send sites (fresh-row reply and stale-catch-up reply) so they can't drift apart.
// The fold used to be gated behind CTM_CONV_TAIL_TRUTH so a client on an
// old/flag-off deploy got a silent empty "complete" page instead of the recovery signal. There
// is no longer a legacy behavior to preserve here — a watermark/cursor miss must always reach
// the client's stale-recovery branches, so the second parameter is accepted (existing call
// sites still pass one) but ignored.
function memdaReplyCursorStale(rowHistory) {
  if (!rowHistory || typeof rowHistory !== 'object') return false;
  return rowHistory.cursorStale === true
    || rowHistory.watermarkStale === true
    || rowHistory.error === 'cursor_expired';
}

// The ONE cursor/watermark-expiry reply shape. The legacy producers
// (_staleMemdaWatermarkResponse, _staleV2HistoryCursor -- _staleMemdaCursorResponse was deleted
// as unreachable dead code) delegate to this and layer their own
// extra/legacy fields on top so existing callers/tests that key on
// their historical shape (cursorStale, the legacy 'cursor_stale' error string, window fields)
// keep working, while every lane now also carries expiredReason/resume for the client fix.
function memdaCursorExpiredReply({ total, projection, reason, newestKey = '', authorityFields = {} }) {
  return {
    messages: [],
    total,
    mode: 'replace',
    cursorStale: true,
    error: 'cursor_expired',
    expiredReason: reason,
    resume: {
      mode: 'replace',
      projectionEpoch: projection.epoch,
      orderingEpoch: projection.orderingEpoch,
      newestKey,
      total,
    },
    watermarkStale: reason === 'anchor_missing' || reason === 'projection_invalid',
    projection,
    ...authorityFields,
  };
}

// v2's client-facing identity space is the placement stable_key
// (conversation_item_placement_v2.stable_key) -- resume.newestKey has no consumer in
// public/js/memda-session.js today, so a miss here is latent, not live.
function _memdaNewestRowUuid(d, sessionId) {
  try {
    const row = d.prepare(`SELECT i.stable_key
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
      WHERE i.session_id = ? AND p.visible=1
      ORDER BY p.position_key DESC, i.stable_key DESC LIMIT 1`).get(sessionId);
    return row?.stable_key ? String(row.stable_key) : '';
  } catch (error) {
    errorSink.report('cursor-expired:newest-key', error, { sessionId });
    return '';
  }
}
// --- Row → message object (mirrors db.js _messageRowToObject for inline rows) ---
function messageRowToObject(row, options = {}) {
  const { overflowPreview, resolveMaxInlineBytes } = require('./inline-row-bounds');
  const includeRowMetadata = options.includeRowMetadata === true;
  const configured = Number(options.maxInlineBytes
    ?? process.env.CTM_MSG_CONTENT_INLINE_MAX
    ?? resolveMaxInlineBytes());
  const maxInlineBytes = configured > 0 ? configured : resolveMaxInlineBytes();
  const contentRef = () => ({
    href: `/api/session/message-content?id=${encodeURIComponent(String(row.ctm_session_id || ''))}&index=${Number(row.message_index)}`,
    messageIndex: Number(row.message_index),
  });
  const attachRowIdentity = (message) => {
    if (!message || typeof message !== 'object') return message;
    const out = { ...message };
    if (row.message_uuid) {
      out.historyRowUuid = String(row.message_uuid);
      out.recordKey = `row:${String(row.message_uuid)}`;
    }
    if (includeRowMetadata && Number.isFinite(Number(row.message_index))) {
      out.historyIndex = Number(row.message_index);
      out.messageIndex = Number(row.message_index);
    }
    if (includeRowMetadata && row.order_key != null) out.orderKey = String(row.order_key);
    // legacy rows carry their
    // turn identity (if any) inside the persisted meta JSON's `metadata.turnId` — mirror
    // it to a top-level field, same shape as v2's `turnId: row.turn_id` (_v2RowToMessage),
    // so a page-row consumer never has to know which authority served the row. Add-only:
    // when the writer never stamped it, this is simply absent (never invented).
    if (includeRowMetadata && out.metadata && out.metadata.turnId != null) {
      out.turnId = String(out.metadata.turnId);
    }
    // Surface the client-minted umsg-<uuid4> identity on user-role
    // rows so the client's uuid-first identity path can unify a live optimistic bubble with
    // its durable row on the FIRST durable reply, instead of waiting for a provider echo that may
    // never carry it. Independent of includeRowMetadata (unlike orderKey) — this is identity, not
    // pagination metadata, and the client only reads it when present.
    if (CTM_CONV_TAIL_TRUTH && String(row.role || '') === 'user') {
      const rowMessageUuid = _extractRowMessageUuid(row.order_key);
      if (rowMessageUuid) out.messageUuid = rowMessageUuid;
    }
    if (includeRowMetadata) {
      out.kind = classifyMemdaRowKind({
        ...out,
        role: row.role || out.role,
        text: row.text ?? out.text ?? out.content,
        kind: row.kind,
        renderObject: out,
      });
      // A v2 row carries the provenance its
      // ingest decided, and the turn-start predicate reads it. A row from the
      // retired legacy row store predates that column entirely, so it has no
      // stored verdict and would otherwise own no turn at all. This legacy
      // boundary — the one place a retired row becomes a message — classifies
      // it once, with the same classifier migration v25 uses on stored rows.
      // The row's kind is left alone: this decides turn ownership, not storage.
      if (String(row.role || out.role || '') === 'user' && !out.provenance) {
        out.provenance = classifyUserProvenance({
          provider: row.source_provider || out.provider || '',
          text: String(row.text ?? out.text ?? out.content ?? ''),
        }).provenance;
      }
    }
    const persistedOverflow = out.metadata?.ctmOverflow;
    if (persistedOverflow) {
      if (Number.isFinite(Number(row.message_index))) out.historyIndex = Number(row.message_index);
      out.contentOverflow = {
        originalBytes: Math.max(0, Number(persistedOverflow?.originalBytes) || 0),
      };
      if (persistedOverflow && out.metadata && typeof out.metadata === 'object') {
        out.metadata = { ...out.metadata };
        delete out.metadata.ctmOverflow;
      }
      out.truncated = true;
      out.contentRef = contentRef();
    }
    let remainingInlineBytes = maxInlineBytes;
    let renderedBytes = 0;
    let boundedRenderedContent = false;
    for (const field of ['text', 'content', 'message']) {
      if (out[field] == null) continue;
      let encoded;
      try {
        encoded = typeof out[field] === 'string' ? out[field] : JSON.stringify(out[field]);
      } catch {
        encoded = String(out[field]);
      }
      const originalBytes = Buffer.byteLength(encoded, 'utf8');
      renderedBytes += originalBytes;
      if (originalBytes <= remainingInlineBytes) {
        remainingInlineBytes -= originalBytes;
        continue;
      }
      out[field] = overflowPreview(encoded, Math.max(0, remainingInlineBytes));
      remainingInlineBytes = 0;
      boundedRenderedContent = true;
    }
    if (boundedRenderedContent) {
      if (Number.isFinite(Number(row.message_index))) out.historyIndex = Number(row.message_index);
      out.truncated = true;
      out.contentRef = contentRef();
      out.contentOverflow = {
        originalBytes: Math.max(renderedBytes, Number(out.contentOverflow?.originalBytes || 0)),
      };
    }
    return out;
  };
  if (row.meta) {
    try {
      const parsed = JSON.parse(row.meta);
      if (parsed && parsed.tcol === 1) {
        const out = { role: row.role, text: row.text, timestamp: row.timestamp || '' };
        if ('parentUuid' in parsed) out.parentUuid = parsed.parentUuid;
        if ('metadata' in parsed) out.metadata = parsed.metadata;
        return attachRowIdentity(out);
      }
      return attachRowIdentity(parsed);
    } catch { /* fall through to columns */ }
  }
  return attachRowIdentity({ role: row.role, text: row.text, timestamp: row.timestamp || '' });
}

// --- Text extraction (mirrors server.js _sessionMessageText) ---
function sessionMessageText(message) {
  if (!message || typeof message !== 'object') return '';
  const direct = message.text ?? message.content ?? message.message ?? '';
  if (typeof direct === 'string') return direct;
  if (Array.isArray(direct)) {
    return direct.map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (typeof part.text === 'string') return part.text;
      if (typeof part.content === 'string') return part.content;
      if (typeof part.message === 'string') return part.message;
      return '';
    }).filter(Boolean).join('\n');
  }
  if (direct && typeof direct === 'object') {
    if (typeof direct.text === 'string') return direct.text;
    if (typeof direct.content === 'string') return direct.content;
    if (typeof direct.message === 'string') return direct.message;
  }
  return '';
}

// --- Turn-start predicate (mirrors server.js _isSessionMessagesTurnStart) ---
// A turn is owned by a HUMAN prompt, and provenance decided that once,
// at ingest (packages/shared/conversation-provenance.js). Nothing here may re-decide it
// from text — that is what the four regexes deleted with this change did.
function isTurnStart(message) {
  if (!message) return false;
  const kind = String(message.kind || '').trim();
  const provenance = String(message.provenance || message?.metadata?.provenance || '');
  // A DURABLE kind is the store's own verdict: only `user_prompt` owns a turn.
  if (DURABLE_KINDS.has(kind)) return kind === 'user_prompt' && provenance === 'human';
  // Everything else -- a live-tail event with no kind yet, or a retired legacy row
  // whose kind is a legacy render class ('conversation', ...) -- is decided by
  // role plus the provenance stamped when the row became a message.
  return String(message.role || '').trim() === 'user' && provenance === 'human';
}

// mirrors db.js _defaultSessionTurnStart
function defaultTurnStart(message) {
  return !!message
    && String(message.role || '').trim() === 'user'
    && String(message.text || message.content || message.message || '').trim().length > 0;
}

function _hasV2Table(d) {
  try { return !!d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_text_items_v2'").get(); }
  catch { return false; }
}

function _hasV2PlacementTable(d) {
  try { return !!d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_item_placement_v2'").get(); }
  catch { return false; }
}

// v2 is the only readable history source now — v23
// dropped the legacy row table and db.js refuses its DDL, so there is no downgrade path
// left to gate behind a flag or a test-env visible-row count.
function _useV2History(d) {
  return _hasV2Table(d);
}

// The legacy row store is gone, so `_legacyMemdaTotal` (below)
// always reports 0 and the rich-projection coverage gate (`richProjectionCoversV2`)
// always refuses coverage, exactly like a session that never had one.
let _sessionMessagesRead; srv.$step(() => { (_sessionMessagesRead = createSessionMessagesReadSelection({
  useV2History: _useV2History,
  v2Total: _v2Total,
  rowTotal: _legacyMemdaTotal,
  cutoverState: _memdaCutoverState,
  richProjectionCoversV2: _legacyCoversReadableV2,
})); }, 'const');
let getMessagesHwm; srv.$step(() => { (getMessagesHwm = _sessionMessagesRead.getMessagesHwm); }, 'const');

// Did the Review page this session serves come from the v2 store, or from the
// JSONL timeline? The read selection is `_useV2History` (the table exists) AND
// the session actually having rows in it; a session with zero v2 rows is still
// served from the JSONL, which is the only case where a JSONL ORDINAL is a
// meaningful way to name a message. Callers that must not guess (truncation)
// ask this before accepting an index.
function sessionHistoryServedFromV2(d, sessionId) {
  return _useV2History(d) && _v2Total(d, sessionId) > 0;
}

function _v2Total(d, sessionId) {
  if (!_hasV2Table(d)) return 0;
  return Number(d.prepare(`
    SELECT COUNT(*) AS n
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id=? AND p.visible=1
  `).get(sessionId).n || 0);
}

// A non-human user row is stored as `context_note`,
// not dropped, and is still a USER-role row — byte-identical predicate to
// conversation-page-v3.js's _sourceRows CASE.
// `sessionOrdinal` is the row's 0-based position among the session's VISIBLE v2
// rows, ordered exactly the way every v2 reader orders them (position_key, then
// stable_key). It is NOT conversation_text_items_v2.item_id: item_id is a
// database-wide primary key, so publishing it as a per-session index made two
// interleaved sessions' records claim indexes from one global sequence. Callers
// that page with LIMIT/OFFSET know the ordinal as `start + k`; the ones that
// select an arbitrary set (a turn, a single row) pass null and publish no index
// rather than a wrong one.
// The store never
// persists a v2 row's raw source uuid (conversation-store-v2.js hashes it
// into provider_message_digest by design), so a user_prompt row's `turn_id`
// -- the opaque per-turn identity `_opaqueTurnId(provider, sessionId,
// semanticMessageKey)` minted FROM that same uuid when the row was admitted
// (lib/conversation-provider-adapters.js) -- is the closest stable surrogate:
// every row admitted under this turn (the prompt itself and everything that
// follows it) carries the SAME turn_id, so it still lets the client pair a
// v2 turn's rows the same way it pairs a legacy row's uuid. `stableKey`
// (the row's own dedup identity) is unaffected.
function _v2RowToMessage(row, sessionOrdinal = null, sessionId = null) { // sessionId: the read-time automation lookup only; null/not given => no `automation` field is published
  const hasOrdinal = Number.isInteger(sessionOrdinal) && sessionOrdinal >= 0;
  const isUserPrompt = row.kind === 'user_prompt';
  // The ONE read-boundary presentation call —
  // every v2 read path goes through this function, so stripping producer-internal labels here
  // covers all of them without touching the stored row.
  const shown = presentV2Row(row);
  return {
    ...(hasOrdinal ? { historyIndex: sessionOrdinal, messageIndex: sessionOrdinal } : {}),
    role: row.kind === 'user_prompt' || row.kind === 'context_note' ? 'user' : 'assistant',
    kind: row.kind,
    provenance: String(row.provenance || ''),
    text: shown.text,
    timestamp: Number(row.created_at_ms) > 0 ? new Date(Number(row.created_at_ms)).toISOString() : '',
    stableKey: row.stable_key,
    recordKey: `conversation-v2:${row.stable_key}`,
    turnId: row.turn_id,
    provider: row.provider,
    model: row.model,
    positionKey: row.position_key,
    durableV2: true,
    // Identity pairing (client memda-session-runtime-helpers.js's
    // turnTerminalOf) keys off `metadata.turnId`, not the top-level field.
    metadata: { turnId: row.turn_id, ...shown.metadata }, ...automationField(sessionId, row),
    ...(isUserPrompt ? { uuid: String(row.turn_id) } : {}),
  };
}

function _v2MessagesPage(d, {
  sessionId, offset = 0, limit = 200, requestedLimit = limit, exactRange = false,
} = {}) {
  const total = _v2Total(d, sessionId);
  const lim = Math.max(1, Math.min(1000, Number(limit) || 200));
  const off = Math.max(0, Number(offset) || 0);
  const start = exactRange ? Math.min(total, off) : Math.max(0, total - off - lim);
  const take = exactRange
    ? Math.max(0, Math.min(lim, total - start))
    : Math.max(0, Math.min(lim, total - off - start));
  const messages = take === 0 ? [] : d.prepare(`
    SELECT i.stable_key,i.turn_id,i.kind,i.provenance,i.text,i.provider,i.model,i.created_at_ms,p.position_key
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id=? AND p.visible=1
     ORDER BY p.position_key ASC, i.stable_key ASC
     LIMIT ? OFFSET ?
  `).all(sessionId, take, start).map((row, index) => _v2RowToMessage(row, start + index, sessionId));
  deriveSetupOwners(messages);
  const requested = Math.max(lim, Math.min(1000, Number(requestedLimit) || lim));
  return {
    messages,
    total,
    has_more: start > 0,
    next_offset: off + take,
    offset: exactRange ? Math.max(0, total - (start + take)) : off,
    range_offset: start,
    ...(exactRange ? {
      exact_range_complete: off + requested <= total,
      residual_ranges: [],
    } : {}),
  };
}

function _v2MessagesTurnPage(d, {
  sessionId, offset = 0, limit = 50, requestedLimit = limit, exactRange = false,
} = {}) {
  const totalMessages = _v2Total(d, sessionId);
  const totalTurns = Number(d.prepare(`
    SELECT COUNT(DISTINCT i.turn_id) AS n
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id=? AND p.visible=1
  `).get(sessionId).n || 0);
  const lim = Math.max(1, Math.min(1000, Number(limit) || 50));
  const off = Math.max(0, Number(offset) || 0);
  const remaining = Math.max(0, totalTurns - off);
  const take = Math.min(lim, remaining);
  const startTurnIdx = exactRange ? Math.min(totalTurns, off) : Math.max(0, totalTurns - off - take);
  const endTurnIdx = exactRange ? Math.min(totalTurns, startTurnIdx + take) : totalTurns - off;
  const turnRows = take === 0 ? [] : d.prepare(`
    SELECT i.turn_id,MIN(p.position_key) AS first_position
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id=? AND p.visible=1
     GROUP BY i.turn_id ORDER BY first_position LIMIT ? OFFSET ?
  `).all(sessionId, endTurnIdx - startTurnIdx, startTurnIdx);
  const turnIds = turnRows.map((row) => row.turn_id);
  const messages = turnIds.length === 0 ? [] : d.prepare(`
    SELECT i.stable_key,i.turn_id,i.kind,i.provenance,i.text,i.provider,i.model,i.created_at_ms,p.position_key
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id=? AND p.visible=1
       AND i.turn_id IN (${turnIds.map(() => '?').join(',')})
     ORDER BY p.position_key ASC
  `).all(sessionId, ...turnIds).map((row, index) => _v2RowToMessage(row, index, sessionId));
  deriveSetupOwners(messages);
  const requested = Math.max(lim, Math.min(1000, Number(requestedLimit) || lim));
  return {
    messages,
    total: totalTurns,
    total_messages: totalMessages,
    has_more: startTurnIdx > 0,
    next_offset: off + turnIds.length,
    page_kind: 'turns',
    turn_count: turnIds.length,
    first_turn_index: turnIds.length ? startTurnIdx : -1,
    last_turn_index: turnIds.length ? endTurnIdx - 1 : -1,
    offset: exactRange ? Math.max(0, totalTurns - endTurnIdx) : off,
    range_offset: startTurnIdx,
    ...(exactRange ? { exact_range_complete: off + requested <= totalTurns, residual_ranges: [] } : {}),
  };
}

// --- Newest-first offset page (mirrors db.js getSessionMessagesPage), O(limit) rows ---
// v2 is the only readable history source. `select()`
// can still report a non-'v2' outcome (a row-count mismatch, or a database with no v2
// store at all — e.g. a fixture built outside db.js's migration ladder), and there is no
// legacy row store left to fall back to for either case, so both get an honest empty page.
//
// The page and the ACTUAL read decision are ONE result of the SAME
// `select()` call — the pair API adds no query, no COUNT, no reselection and no fallback,
// and `getMessagesPage` below keeps its exact old page-only public shape.
function getMessagesPageWithSelection(d, {
  sessionId, offset = 0, limit = 200, requestedLimit = limit, exactRange = false,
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
        _v2MessagesPage(d, { sessionId, offset, limit, requestedLimit, exactRange }),
        selection,
        includeSelection,
      ),
      selection,
    };
  }
  return {
    page: _sessionMessagesRead.decorate({
      messages: [], total: selection.total, has_more: false, next_offset: Number(offset) || 0,
    }, selection, includeSelection),
    selection,
  };
}

function getMessagesPage(d, {
  sessionId, offset = 0, limit = 200, requestedLimit = limit, exactRange = false,
  preferRichProjection = false, expectedRowCount,
} = {}) {
  return getMessagesPageWithSelection(d, {
    sessionId, offset, limit, requestedLimit, exactRange, preferRichProjection, expectedRowCount,
  }).page;
}

// Bounded newest rows for synchronous summary consumers. This deliberately has no COUNT(*) and
// no offset math: callers already have an approximate total in the published row cursor.
function getMessagesRecent(d, { sessionId, limit = 200 } = {}) {
  if (_useV2History(d)) {
    const lim = Math.max(1, Math.min(1000, Number(limit) || 200));
    const rows = d.prepare(`
      SELECT i.stable_key,i.turn_id,i.kind,i.provenance,i.text,i.provider,i.model,i.created_at_ms,p.position_key
        FROM conversation_text_items_v2 i
        JOIN conversation_item_placement_v2 p
          ON p.session_id=i.session_id AND p.stable_key=i.stable_key
       WHERE i.session_id=? AND p.visible=1 ORDER BY p.position_key DESC LIMIT ?
    `).all(sessionId, lim);
    rows.reverse();
    const messages = rows.map((row, index) => _v2RowToMessage(row, index, sessionId));
    deriveSetupOwners(messages);
    return { messages };
  }
  // No v2 store means no history to read — there is no legacy
  // row table left to fall back to.
  return { messages: [] };
}

function encodeMemdaHistoryCursor(value) {
  try {
    return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  } catch {
    return '';
  }
}

function decodeMemdaHistoryCursor(cursor) {
  try {
    const encoded = String(cursor || '');
    if (!encoded || encoded.length > 2048) return null;
    const value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!value || !value.s || !value.u) return null;
    if (value.v === 1 && Number.isInteger(Number(value.e))) {
      return {
        version: 1,
        sessionId: String(value.s),
        beforeMessageUuid: String(value.u),
        projectionEpoch: Number(value.e),
      };
    }
    if (value.v === 2 && Number.isInteger(Number(value.oe)) && typeof value.k === 'string' && value.k) {
      return {
        version: 2,
        sessionId: String(value.s),
        beforeMessageUuid: String(value.u),
        beforeOrderKey: value.k,
        orderingEpoch: Number(value.oe),
      };
    }
    return null;
  } catch {
    return null;
  }
}

// Peeks a `before`/`afterCursor` value to say which lane MINTED it,
// without validating it against the DB (that remains each lane's own job -- an unreadable/
// wrong-session cursor still expires exactly as it does today, this only decides which lane
// gets the first shot at it). The structured lane's cursor uses the legacy v1/v2 envelope
// (decodeMemdaHistoryCursor); the v2 lane uses the v4 envelope (_decodeMemdaHistoryV2Cursor).
// The two encodings are mutually exclusive (different `v` values), so at most one matches.
function _decodeMemdaHistoryCursorLane(encoded, sessionId) {
  const raw = String(encoded || '');
  if (!raw) return null;
  const sid = String(sessionId || '');
  const legacy = decodeMemdaHistoryCursor(raw);
  if (legacy && legacy.sessionId === sid) return 'structured';
  const v2 = _decodeMemdaHistoryV2Cursor(raw);
  if (v2 && v2.sessionId === sid) return 'v2';
  return null;
}

function _hasCutoverV2Table(d) {
  try {
    return !!d.prepare(`SELECT 1 FROM sqlite_master
      WHERE type='table' AND name='conversation_session_cutover_v2'`).get();
  } catch {
    return false;
  }
}

// Delegates to lib/legacy-v2-coverage.js, the shared
// leaf both this file and the retired healer now depend on downward — the query
// itself lives there so the two files stop cross-requiring each other.
function _memdaCutoverState(d, sessionId) {
  return _legacyV2Coverage.memdaCutoverState(d, sessionId);
}

// A session whose cutover row is not
// 'active' is never a lie-free 100%-imported view, no matter which store (legacy or v2-partial)
// happens to be richer right now. Callers that only look at `messages`/`total` cannot tell
// "this is everything" from "this is everything imported so far" — importProgress makes that
// distinction explicit and cheap (it's already-fetched cutover row fields, no extra query).
// The session-open tail-first import lane
// (lib/memda-history-migrator-v2.js's importMemdaHistoryTailWindowV2) commits the newest bytes
// of an over-ceiling active source WITHOUT moving the head lane's byte cursor, so there is a
// real, byte-addressed hole between what the head lane has walked to and where the tail window
// started. This is metadata about that hole, not a synthetic row: conversation_text_items_v2 has
// no "this row is head vs tail" column (by design — dedup is content-keyed, not lane-tagged), so
// the client cannot be handed a precise insertion point in the position_key-ordered message
// list without a schema/positional change out of scope here. Emitting the byte range here
// is the documented restart-gated follow-up: a future client change can render a marker at the
// right point once it has this signal; today the payload only carries the fact that a gap
// exists and its byte extent.
function _memdaImportGap(d, sessionId) {
  if (!_hasCutoverV2Table(d)) return null;
  try {
    const row = d.prepare(`SELECT source_id,tail_start_byte
      FROM conversation_session_cutover_v2 WHERE session_id=? AND state='active'`).get(sessionId);
    const tailStartByte = Math.max(0, Number(row?.tail_start_byte || 0));
    if (!row || tailStartByte <= 0) return null;
    const cursor = d.prepare(`SELECT byte_offset FROM conversation_ingest_cursor_v2
      WHERE source_id=? AND provider='memda'`).get(row.source_id);
    const headByteCursor = Math.max(0, Number(cursor?.byte_offset || 0));
    if (headByteCursor >= tailStartByte) return null;
    return {
      kind: 'import-gap',
      startByte: headByteCursor,
      endByte: tailStartByte,
    };
  } catch {
    // A gap-metadata read failure must never block serving history — worst case the client
    // simply doesn't see the (already best-effort) hint this pass.
    return null;
  }
}

function _memdaImportProgress(cutover) {
  if (!cutover || cutover.state === 'active') return null;
  return {
    state: String(cutover.state),
    ingestedBytes: Math.max(0, Number(cutover.import_byte_offset || 0)),
    totalBytes: Math.max(0, Number(cutover.import_source_size || 0)),
    error: String(cutover.last_error_code || ''),
  };
}

// The legacy row store is gone (v23 dropped the
// table; db.js refuses its DDL) — there is no legacy total or legacy max timestamp to
// report, so both always signal "no legacy source", exactly as they always did in
// practice once the table stopped existing (the table-existence guards these replaced
// never had anywhere else to go but `0`/`null`).
function _legacyMemdaTotal() {
  return 0;
}

// A store's row COUNT says nothing about which store
// has the user's most recent turn — kept as a named seam for memda-history-source-selection's
// freshness tiebreaker even though there is no legacy source left to compare against.
function _legacyMaxTimestampMs() {
  return null;
}

// v2's created_at_ms is already an epoch-ms integer — directly comparable with the parsed
// legacy timestamp above.
function _v2MaxTimestampMs(d, sessionId) {
  if (!_hasV2Table(d)) return null;
  try {
    const row = d.prepare(`SELECT MAX(i.created_at_ms) AS ts
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
      WHERE i.session_id=? AND p.visible=1`).get(sessionId);
    const ts = Number(row?.ts);
    return Number.isFinite(ts) && ts > 0 ? ts : null;
  } catch {
    return null;
  }
}

// Delegates to lib/legacy-v2-coverage.js — see
// _memdaCutoverState's comment just above.
function _legacyCoversReadableV2(d, sessionId, opts = {}) {
  return _legacyV2Coverage.legacyCoversReadableV2(d, sessionId, opts);
}

function _encodeMemdaHistoryV2Cursor({ sessionId, generation, positionKey, stableKey }) {
  return encodeMemdaHistoryCursor({
    v: 4,
    s: String(sessionId),
    g: Number(generation),
    k: String(positionKey),
    u: String(stableKey),
  });
}

function _decodeMemdaHistoryV2Cursor(encoded) {
  try {
    const raw = String(encoded || '');
    if (!raw || raw.length > 2048) return null;
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (value?.v !== 4 || !value.s || !value.u || !value.k
        || !Number.isSafeInteger(Number(value.g)) || Number(value.g) < 0) return null;
    return {
      sessionId: String(value.s),
      generation: Number(value.g),
      positionKey: String(value.k),
      stableKey: String(value.u),
    };
  } catch {
    return null;
  }
}

function _v2HistoryRows(d, sessionId, { start, take }) {
  if (take <= 0) return [];
  return d.prepare(`
    SELECT i.item_id,i.stable_key,i.turn_id,i.kind,i.provenance,i.text,i.provider,i.model,
           i.created_at_ms,p.position_key
      FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id=i.session_id AND p.stable_key=i.stable_key
     WHERE i.session_id=? AND p.visible=1
     ORDER BY p.position_key,i.stable_key LIMIT ? OFFSET ?
  `).all(sessionId, take, start);
}

function _v2HistoryMessage(row, index) {
  const message = _v2RowToMessage(row);
  return {
    ...message,
    historyRowUuid: String(row.stable_key),
    historyIndex: index,
    messageIndex: index,
    orderKey: String(row.position_key),
  };
}

// The reason defaults to 'generation_changed' (a stale/wrong v2 cursor generation); the around
// branch passes 'anchor_missing' when the identity it was given resolves to no row at all.
// error stays the legacy 'cursor_stale' string -- tests/public/js/memda-session.js key on it --
// with expiredReason/resume layered on top.
function _staleV2HistoryCursor(d, sessionId, {
  total, generation, authoritative, sourceAuthority, cursor, reason = 'generation_changed', projection = null,
}) {
  const proj = projection || _memdaProjectionSnapshot(total);
  const newestKey = _memdaNewestRowUuid(d, sessionId);
  return {
    ...memdaCursorExpiredReply({ total, projection: proj, reason, newestKey, authorityFields: {} }),
    error: 'cursor_stale',
    hasMore: false,
    offset: 0,
    windowStart: 0,
    windowEnd: 0,
    promptEntries: [],
    promptCount: 0,
    olderCursor: null,
    newerCursor: null,
    hasMoreNewer: false,
    firstMessageIndex: null,
    lastMessageIndex: null,
    reanchorStableKey: cursor?.stableKey || '',
    authoritative,
    sourceAuthority,
    generation,
    importGap: null,
  };
}
// @a4-epilogue-begin
srv.$provide({
  get errorSink() { return errorSink; }, get MEMDA_HISTORY_VIEW() { return MEMDA_HISTORY_VIEW; },
  get HISTORY_VIEW_OBSERVATION_SCOPE() { return HISTORY_VIEW_OBSERVATION_SCOPE; },
  get NAMESPACE_READ_FAILED() { return NAMESPACE_READ_FAILED; },
  get MEMDA_HISTORY_OBSERVATION_FIELDS() { return MEMDA_HISTORY_OBSERVATION_FIELDS; },
  get memdaReplyCursorStale() { return memdaReplyCursorStale; },
  get memdaCursorExpiredReply() { return memdaCursorExpiredReply; },
  get _memdaNewestRowUuid() { return _memdaNewestRowUuid; },
  get messageRowToObject() { return messageRowToObject; },
  get sessionMessageText() { return sessionMessageText; }, get isTurnStart() { return isTurnStart; },
  get defaultTurnStart() { return defaultTurnStart; },
  get _hasV2PlacementTable() { return _hasV2PlacementTable; }, get _useV2History() { return _useV2History; },
  get _sessionMessagesRead() { return _sessionMessagesRead; }, get getMessagesHwm() { return getMessagesHwm; },
  get sessionHistoryServedFromV2() { return sessionHistoryServedFromV2; }, get _v2Total() { return _v2Total; },
  get _v2RowToMessage() { return _v2RowToMessage; }, get _v2MessagesTurnPage() { return _v2MessagesTurnPage; },
  get getMessagesPageWithSelection() { return getMessagesPageWithSelection; },
  get getMessagesPage() { return getMessagesPage; }, get getMessagesRecent() { return getMessagesRecent; },
  get encodeMemdaHistoryCursor() { return encodeMemdaHistoryCursor; },
  get decodeMemdaHistoryCursor() { return decodeMemdaHistoryCursor; },
  get _decodeMemdaHistoryCursorLane() { return _decodeMemdaHistoryCursorLane; },
  get _memdaCutoverState() { return _memdaCutoverState; }, get _memdaImportGap() { return _memdaImportGap; },
  get _memdaImportProgress() { return _memdaImportProgress; },
  get _legacyMemdaTotal() { return _legacyMemdaTotal; },
  get _legacyMaxTimestampMs() { return _legacyMaxTimestampMs; },
  get _v2MaxTimestampMs() { return _v2MaxTimestampMs; },
  get _legacyCoversReadableV2() { return _legacyCoversReadableV2; },
  get _encodeMemdaHistoryV2Cursor() { return _encodeMemdaHistoryV2Cursor; },
  get _decodeMemdaHistoryV2Cursor() { return _decodeMemdaHistoryV2Cursor; },
  get _v2HistoryRows() { return _v2HistoryRows; }, get _v2HistoryMessage() { return _v2HistoryMessage; },
  get _staleV2HistoryCursor() { return _staleV2HistoryCursor; },
}, 'cccccfffffffffccffffffffffffffffffffff');
}; // @a4-epilogue-end
