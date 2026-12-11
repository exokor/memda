// @a4-section memda-ctm-history/part-03 -- moved verbatim from ../memda-ctm-history.js (V lines 2189-3193) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let MEMDA_CHECKPOINT_TARGET_BYTES, MEMDA_HISTORY_CACHE_MIN_BYTES, PENDING_PERMISSION_TAIL_BYTES,
  _assignMemdaProjectionSourceOrdinals, _cloneJson, _memdaCheckpointFold, _memdaCheckpointMessageKey,
  _memdaFinishHistory, _memdaFoldChunk, _memdaHistoryCache, _memdaHistoryCacheStore, _memdaKeylessDropWarned,
  _memdaKeylessDroppedCount, _newMemdaParseState, _retainMemdaProjectionOrdinals, _serializeMemdaCheckpoint,
  _syncMemdaRawMessageOrdinals, checkpointTextCapEnabled, cloneToolCalls, createMemdaDeltaCheckpoint,
  extractText, humanTurnIdForMessage, isDeepStrictEqual, isMemdaDeltaCheckpoint, isPartRecordType,
  isTerminalToolBoundary, normalizeMemdaDisplayContent, transcriptSource, withPriorAnswerHeader;
srv.$mirrors({
  MEMDA_CHECKPOINT_TARGET_BYTES: (v) => { MEMDA_CHECKPOINT_TARGET_BYTES = v; },
  MEMDA_HISTORY_CACHE_MIN_BYTES: (v) => { MEMDA_HISTORY_CACHE_MIN_BYTES = v; },
  PENDING_PERMISSION_TAIL_BYTES: (v) => { PENDING_PERMISSION_TAIL_BYTES = v; },
  _assignMemdaProjectionSourceOrdinals: (v) => { _assignMemdaProjectionSourceOrdinals = v; },
  _cloneJson: (v) => { _cloneJson = v; }, _memdaCheckpointFold: (v) => { _memdaCheckpointFold = v; },
  _memdaCheckpointMessageKey: (v) => { _memdaCheckpointMessageKey = v; },
  _memdaFinishHistory: (v) => { _memdaFinishHistory = v; }, _memdaFoldChunk: (v) => { _memdaFoldChunk = v; },
  _memdaHistoryCache: (v) => { _memdaHistoryCache = v; },
  _memdaHistoryCacheStore: (v) => { _memdaHistoryCacheStore = v; },
  _memdaKeylessDropWarned: (v) => { _memdaKeylessDropWarned = v; },
  _memdaKeylessDroppedCount: (v) => { _memdaKeylessDroppedCount = v; },
  _newMemdaParseState: (v) => { _newMemdaParseState = v; },
  _retainMemdaProjectionOrdinals: (v) => { _retainMemdaProjectionOrdinals = v; },
  _serializeMemdaCheckpoint: (v) => { _serializeMemdaCheckpoint = v; },
  _syncMemdaRawMessageOrdinals: (v) => { _syncMemdaRawMessageOrdinals = v; },
  checkpointTextCapEnabled: (v) => { checkpointTextCapEnabled = v; },
  cloneToolCalls: (v) => { cloneToolCalls = v; },
  createMemdaDeltaCheckpoint: (v) => { createMemdaDeltaCheckpoint = v; },
  extractText: (v) => { extractText = v; }, humanTurnIdForMessage: (v) => { humanTurnIdForMessage = v; },
  isDeepStrictEqual: (v) => { isDeepStrictEqual = v; },
  isMemdaDeltaCheckpoint: (v) => { isMemdaDeltaCheckpoint = v; },
  isPartRecordType: (v) => { isPartRecordType = v; },
  isTerminalToolBoundary: (v) => { isTerminalToolBoundary = v; },
  normalizeMemdaDisplayContent: (v) => { normalizeMemdaDisplayContent = v; },
  transcriptSource: (v) => { transcriptSource = v; },
  withPriorAnswerHeader: (v) => { withPriorAnswerHeader = v; },
});
// @a4-prelude-end

function _checkpointBytes(checkpoint) {
  return Buffer.byteLength(JSON.stringify(checkpoint), 'utf8');
}

function _compactMemdaCheckpoint(checkpoint) {
  if (!checkpointTextCapEnabled() || _checkpointBytes(checkpoint) <= MEMDA_CHECKPOINT_TARGET_BYTES) {
    return checkpoint;
  }
  const fold = checkpoint.fold;
  const pendingPermissionUuid = new Set((fold.permissionCards || [])
    .map((pair) => String(pair?.[1]?.uuid || ''))
    .filter(Boolean));

  // Old ancestry is comparison/display assistance, not open-turn parser state.
  // Retain the newest links; committed rows already own their resolved parents.
  while (fold.parentLinks.length > 512 && _checkpointBytes(checkpoint) > MEMDA_CHECKPOINT_TARGET_BYTES) {
    fold.parentLinks.splice(0, Math.max(1, Math.floor(fold.parentLinks.length / 4)));
  }

  // Closed recent rows are retained only to suppress duplicate projection on
  // the next chunk. Dropping the oldest copy is safe because durable upserts are
  // identity-idempotent. Pending permission cards are mutable across chunks and
  // therefore must remain byte-exact in both checkpoint collections.
  while (fold.recentMessages.length > 8 && _checkpointBytes(checkpoint) > MEMDA_CHECKPOINT_TARGET_BYTES) {
    const removable = fold.recentMessages.findIndex((message) => {
      const uuid = String(message?.uuid || '');
      return !pendingPermissionUuid.has(uuid)
        && message?.metadata?.permission?.status !== 'pending';
    });
    if (removable < 0) break;
    fold.recentMessages.splice(removable, 1);
  }

  while (fold.projectionSourceOrdinals.length > 64
      && _checkpointBytes(checkpoint) > MEMDA_CHECKPOINT_TARGET_BYTES) {
    fold.projectionSourceOrdinals.splice(0, Math.floor(fold.projectionSourceOrdinals.length / 2));
  }
  return checkpoint;
}

// Fold an appended byte range against a serializable, bounded continuation. The
// returned messages are only new or changed durable rows; open-turn state and
// pending permission cards remain in the checkpoint instead of requiring the
// historical JSONL prefix on the next process start.
function foldMemdaIncrementalDelta(checkpoint, chunk, options = {}) {
  const priorCheckpoint = isMemdaDeltaCheckpoint(checkpoint)
    ? checkpoint : createMemdaDeltaCheckpoint();
  const state = _memdaCheckpointFold(priorCheckpoint);
  let nextSourceOrdinal = Math.max(0, Number(priorCheckpoint.nextSourceOrdinal || 0));
  const priorMessages = _memdaFinishHistory(state);
  nextSourceOrdinal = _assignMemdaProjectionSourceOrdinals(priorMessages, state, nextSourceOrdinal);
  _syncMemdaRawMessageOrdinals(state, priorMessages);
  const priorByKey = new Map();
  for (const message of priorMessages) {
    const key = _memdaCheckpointMessageKey(message);
    if (key) priorByKey.set(key, message);
  }
  const priorPermissions = new Map();
  for (const [permId, card] of state.permissionCards.entries()) {
    priorPermissions.set(permId, _cloneJson(card, card));
  }

  _memdaFoldChunk(state, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk || ''));
  state.messages = mergeMemdaHistories(state.messages, {
    duplicateWindowMs: 10 * 60 * 1000,
    turnBoundaryAware: true,
  });
  attachDisplayParents(state.messages, state.parentByUuid);

  const currentMessages = _memdaFinishHistory(state);
  nextSourceOrdinal = _assignMemdaProjectionSourceOrdinals(currentMessages, state, nextSourceOrdinal);
  _syncMemdaRawMessageOrdinals(state, currentMessages);

  const currentByKey = new Map();
  const changed = [];
  for (const message of currentMessages) {
    const key = _memdaCheckpointMessageKey(message);
    if (!key) {
      // A message with no
      // stable checkpoint identity is excluded from change-detection (and therefore from this
      // delta's projected/committed rows) with no signal that anything was dropped. No sessionId
      // is available at this layer (foldMemdaIncrementalDelta is a pure checkpoint transform, not
      // session-scoped) to route through the per-session migration-step telemetry event, so this
      // is a module counter + log-once fallback per the explicit allowance. The drop
      // itself is unchanged.
      srv.$set('_memdaKeylessDroppedCount', _memdaKeylessDroppedCount + (1), '+=');
      if (!_memdaKeylessDropWarned) {
        srv.$set('_memdaKeylessDropWarned', true);
        console.warn('[memda-ctm-history] dropping keyless message(s) during incremental fold '
          + '(no stable checkpoint identity) — dropped row is kept in the live projection but '
          + `not tracked for change-detection dedupe; role=${String(message?.role || '')}`);
      }
      continue;
    }
    currentByKey.set(key, message);
    const prior = priorByKey.get(key);
    if (!prior || !isDeepStrictEqual(prior, message)) changed.push(message);
  }
  for (const [permId, card] of state.permissionCards.entries()) {
    const before = priorPermissions.get(permId);
    if (before != null && !isDeepStrictEqual(before, card)) {
      const key = _memdaCheckpointMessageKey(card);
      if (!key || !changed.some((message) => _memdaCheckpointMessageKey(message) === key)) {
        changed.push(_cloneJson(card, card));
      }
    }
  }
  const removedMessages = priorMessages.filter((message) => {
    const key = _memdaCheckpointMessageKey(message);
    return key && !currentByKey.has(key);
  });
  const projected = memdaHistoryForReview(changed);
  const projectedRemoved = memdaHistoryForReview(removedMessages);
  const insertedKeys = new Set(priorByKey.keys());
  let rowCount = Math.max(0, Number(priorCheckpoint.rowCount || 0));
  let promptCount = Math.max(0, Number(priorCheckpoint.promptCount || 0));
  for (const message of changed) {
    const key = _memdaCheckpointMessageKey(message);
    if (key && !insertedKeys.has(key)) {
      rowCount += 1;
      if (message.role === 'user') promptCount += 1;
    }
  }
  for (const message of removedMessages) {
    rowCount = Math.max(0, rowCount - 1);
    if (message.role === 'user') promptCount = Math.max(0, promptCount - 1);
  }
  _retainMemdaProjectionOrdinals(state, currentMessages);
  const nextCheckpoint = _serializeMemdaCheckpoint(state, {
    consumedBytes: options.consumedBytes,
    prefixGuard: options.prefixGuard,
    nextSourceOrdinal,
    rowCount,
    promptCount,
  });
  nextCheckpoint.rebuildProjection = priorCheckpoint.rebuildProjection === true;
  nextCheckpoint.cleanupPending = priorCheckpoint.cleanupPending === true;
  return {
    messages: projected,
    removedMessages: projectedRemoved,
    checkpoint: nextCheckpoint,
    rowsParsed: projected.length + projectedRemoved.length,
  };
}

// Rewrite detector: hash of the file's last ≤256 bytes at `endOffset`. Memda
// transcripts are append-only by contract; a truncate/rewrite invalidates the
// resumable state and forces a cold re-parse.
function _memdaTailGuard(filePath, endOffset) {
  const len = Math.min(256, Math.max(0, Number(endOffset) || 0));
  if (len === 0) return 'empty';
  try {
    const tail = transcriptSource.readTranscriptRangeSync(filePath, endOffset - len, endOffset);
    return require('crypto').createHash('sha1').update(tail).digest('hex');
  } catch {
    return null;
  }
}

function _memdaReadRange(filePath, start, end) {
  const len = Math.max(0, end - start);
  if (len === 0) return Buffer.alloc(0);
  return transcriptSource.readTranscriptSpanSync(filePath, start, end);
}

function _readMemdaCtmHistorySource(filePath) {
  if (!filePath) return { history: [], state: null };
  const st = transcriptSource.statTranscriptSync(filePath);
  if (!st.exists) return { history: [], state: null };
  const cacheable = st.size >= MEMDA_HISTORY_CACHE_MIN_BYTES;
  const hit = _memdaHistoryCache.get(filePath);
  if (cacheable && hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
    _memdaHistoryCache.delete(filePath); // LRU touch: re-insert as most-recent
    _memdaHistoryCache.set(filePath, hit);
    return {
      history: hit.history.slice(), // array copy so callers cannot poison the cache
      state: hit.state || null,
    };
  }

  // Incremental resume: prior fold state, file only grew, and the byte prefix we
  // already consumed is untouched (tail-guard hash). Parses ONLY the new bytes.
  if (hit && hit.state && st.size >= hit.state.consumedBytes
      && hit.state.guard
      && _memdaTailGuard(filePath, hit.state.consumedBytes) === hit.state.guard) {
    const state = hit.state;
    try {
      const chunk = _memdaReadRange(filePath, state.consumedBytes, st.size);
      _memdaFoldChunk(state, chunk);
      state.consumedBytes = st.size;
      state.guard = _memdaTailGuard(filePath, st.size) || '';
      const history = _memdaFinishHistory(state);
      // bytes: file size ×2 — the entry retains both the merged history (clones) and
      // the resumable fold state (originals).
      _memdaHistoryCacheStore(filePath, { size: st.size, mtimeMs: st.mtimeMs, history, state, bytes: st.size * 2 });
      return { history: history.slice(), state };
    } catch {
      // fall through to the cold whole-file parse
    }
  }

  // Cold parse: fresh fold state over the whole file.
  let raw = null;
  try { raw = transcriptSource.readTranscriptBufferSync(filePath); } catch { return { history: [], state: null }; }
  const state = _newMemdaParseState();
  _memdaFoldChunk(state, raw);
  state.consumedBytes = st.size;
  state.guard = _memdaTailGuard(filePath, st.size) || '';
  const history = _memdaFinishHistory(state);
  if (cacheable) {
    _memdaHistoryCacheStore(filePath, { size: st.size, mtimeMs: st.mtimeMs, history, state, bytes: st.size * 2 });
    return { history: history.slice(), state }; // cached `history` is shared read-only
  }
  return { history, state };
}

function readMemdaCtmHistory(filePath) {
  const history = _readMemdaCtmHistorySource(filePath).history;
  return _conversationV2HistoryEnforced() ? _sanitizeStoredMemdaHistory(history) : history;
}

// The open turn's synthesized activity row (tool calls, thinking, segments, provider attempts), or null
// when the transcript's last turn is closed. The v2 text store never holds it, so the history reply
// appends it transiently while a turn is in flight. Reuses the cached incremental fold above (no second
// read). The v2 store serves a prompt with `uuid = turn_id`, so the row is re-parented to that turn id
// (humanTurnIdForMessage, the importer's own derivation) and given an identity of its own.
function readMemdaOpenTurnActivity(filePath, sessionId) {
  const history = _readMemdaCtmHistorySource(filePath).history;
  const last = history[history.length - 1];
  if (!last || last.liveActivity !== true || last.metadata?.source !== 'memda-open-turn-activity') return null;
  const prompt = history.find((m) => m && m.role === 'user' && m.uuid === last.parentUuid);
  const turnId = prompt ? humanTurnIdForMessage('memda', sessionId, prompt) : '';
  if (!turnId) return null;
  return {
    ...last,
    uuid: `memda-open-turn-${turnId}`,
    parentUuid: turnId,
    displayParentUuid: turnId,
    metadata: { ...last.metadata, turnId },
  };
}

function _conversationV2HistoryEnforced() {
  // The rollback flag is test-only; production raw history is always sanitized.
  return !process.env.NODE_TEST_CONTEXT || process.env.CTM_CONVERSATION_V2_HISTORY === '1';
}

function _storedMemdaText(message) {
  const content = message?.content ?? message?.text;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.map((part) => {
    if (typeof part === 'string') return part;
    if (!part || typeof part !== 'object' || part.thought === true || part.thinking === true) return '';
    const type = String(part.type || '').trim().toLowerCase();
    if (!['text', 'input_text', 'output_text'].includes(type)) return '';
    return typeof part.text === 'string' ? part.text : '';
  }).filter(Boolean).join('\n').trim();
}

function _sanitizeStoredMemdaMessage(message) {
  if (!message || !['user', 'assistant'].includes(String(message.role || ''))) return null;
  const text = _storedMemdaText(message);
  if (!text) return null;
  const role = message.role;
  return {
    role,
    kind: role === 'user' ? 'user_prompt' : 'assistant_final',
    content: text,
    text,
    // Conversation-view: the entry reader decided this once. This
    // whitelist is what survives into the delta the importer admits, so
    // dropping it here would leave every Memda prompt unstamped -- and an
    // unstamped user row is refused by admission, i.e. silently lost.
    ...(message.provenance ? { provenance: String(message.provenance) } : {}),
    timestamp: String(message.timestamp || ''),
    ...(message.uuid ? { uuid: String(message.uuid) } : {}),
    ...(message.parentUuid != null ? { parentUuid: String(message.parentUuid) } : {}),
    ...(message.displayParentUuid != null
      ? { displayParentUuid: String(message.displayParentUuid) } : {}),
  };
}

function _sanitizeStoredMemdaHistory(messages) {
  return (Array.isArray(messages) ? messages : [])
    .map(_sanitizeStoredMemdaMessage)
    .filter(Boolean);
}

function readMemdaCtmTurnSource(filePath) {
  const { history, state } = _readMemdaCtmHistorySource(filePath);
  const data = state && state.latestEmbeddedCompaction;
  return {
    history,
    embeddedCompaction: data ? {
      data,
      afterUuids: new Set(state.embeddedCompactionAfterUuids || []),
    } : null,
  };
}

// Resolve each displayed message's display-parent: the nearest ANCESTOR that is itself a
// displayed message, walking the COMPLETE record chain (parentByUuid) through the tool_call/
// tool_result parts that thread the jsonl but are not rendered. This gives the client branch
// tree exact edges (assistant -> user) instead of an order heuristic; raw parentUuid stays
// on the message for stream-dedup. No-op for messages without uuids (legacy data).
function attachDisplayParents(messages, parentByUuid) {
  if (!Array.isArray(messages) || !parentByUuid) return messages;
  const displayed = new Set();
  for (const m of messages) { if (m && m.uuid) displayed.add(m.uuid); }
  let previousDisplayedUuid = '';
  for (const m of messages) {
    if (!m || !m.uuid) continue;
    let cur = m.parentUuid != null ? m.parentUuid : null;
    const seen = new Set();
    let resolved = '';
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (cur !== m.uuid && displayed.has(cur)) { resolved = cur; break; }
      cur = Object.prototype.hasOwnProperty.call(parentByUuid, cur) ? parentByUuid[cur] : null;
    }
    if (process.env.MEMDA_HISTORY_REPAIR !== '0' && !resolved && previousDisplayedUuid && m.role !== 'user') {
      resolved = previousDisplayedUuid;
    }
    m.displayParentUuid = resolved;
    previousDisplayedUuid = m.uuid;
  }
  return messages;
}

function normalizeWhitespace(value) {
  return String(value || '').trim().replace(/\s+/g, ' ');
}

function messageContent(message) {
  if (!message || typeof message !== 'object') return '';
  if (message.content !== undefined) return extractText(message.content);
  if (message.text !== undefined) return extractText(message.text);
  if (message.message && message.message.content !== undefined) return extractText(message.message.content);
  return '';
}

function messageTimestamp(message) {
  return message?.timestamp || message?.created_at || message?.createdAt || '';
}

function messageTimeMs(message) {
  const raw = messageTimestamp(message);
  if (!raw) return 0;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(raw))
    ? String(raw).replace(' ', 'T') + 'Z'
    : raw;
  const ms = new Date(normalized).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function readJsonlTailEntries(filePath, maxBytes = PENDING_PERMISSION_TAIL_BYTES) {
  if (!filePath) return [];
  const stat = transcriptSource.statTranscriptSync(filePath);
  if (!stat.exists || !stat.size) return [];
  const bytes = Math.min(stat.size, Math.max(1, Number(maxBytes) || PENDING_PERMISSION_TAIL_BYTES));
  try {
    let text = transcriptSource.readTranscriptRangeSync(filePath, stat.size - bytes, stat.size).toString('utf8');
    if (stat.size > bytes) {
      const firstNewline = text.indexOf('\n');
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
    }
    return text
      .split('\n')
      .filter(line => line.trim())
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function permissionKey(data = {}) {
  return String(data.permId || data.permissionId || data.permission_context_id || data.permissionContextId || data.toolCallId || data.tool_call_id || '');
}

function pendingPermissionFromEntries(entries) {
  const pending = new Map();
  const clearPermission = (data = {}) => {
    const key = permissionKey(data);
    if (key) pending.delete(key);
    const toolCallId = String(data.toolCallId || data.tool_call_id || '');
    if (toolCallId) {
      for (const [candidateKey, value] of pending) {
        if (String(value.toolCallId || '') === toolCallId) pending.delete(candidateKey);
      }
    }
  };
  const clearAll = () => pending.clear();

  for (const entry of Array.isArray(entries) ? entries : []) {
    const data = entry?.data && typeof entry.data === 'object' ? entry.data : {};
    if (entry?.type === 'assistant' || isTerminalToolBoundary(entry)) {
      clearAll();
      continue;
    }
    if (!isPartRecordType(entry?.type)) continue;

    if (entry.partType === 'lane_event') {
      const name = String(data.name || '').toLowerCase();
      if (name === 'session.waiting') {
        const key = permissionKey(data.data || data) || `lane:${entry.timestamp || pending.size}`;
        pending.set(key, {
          permId: String((data.data || data).permId || ''),
          permissionContextId: String((data.data || data).permissionContextId || ''),
          toolCallId: String((data.data || data).toolCallId || ''),
          tool: String((data.data || data).name || data.tool || ''),
          command: '',
          reason: String(data.reason || 'Waiting for your approval'),
          waitingFor: String((data.data || data).waitingFor || ''),
          timestamp: entry.timestamp || data.timestamp || '',
          transcriptPath: entry.__ctmFilePath || '',
          source: 'lane_event',
        });
      } else if (name === 'session.running' || name === 'session.idle' || name === 'session.finished' || name === 'session.failed' || name === 'session.blocked') {
        clearAll();
      }
      continue;
    }

    if (entry.partType === 'permission_request') {
      const input = data.input && typeof data.input === 'object' ? data.input : {};
      const key = permissionKey(data) || `permission:${entry.timestamp || pending.size}`;
      const existing = pending.get(key) || {};
      const intent = data.intent && typeof data.intent === 'object' ? _cloneJson(data.intent, {}) : null;
      const approvalOptions = Array.isArray(intent?.approvalOptions)
        ? intent.approvalOptions.slice()
        : (Array.isArray(data.approvalOptions)
          ? data.approvalOptions.slice()
          : (Array.isArray(data.approval_options)
            ? data.approval_options.slice()
            : (existing.approvalOptions || [])));
      pending.set(key, {
        ...existing,
        permId: String(data.permId || existing.permId || ''),
        permissionContextId: String(data.permissionContextId || existing.permissionContextId || ''),
        toolCallId: String(data.toolCallId || existing.toolCallId || ''),
        tool: String(data.tool || data.name || existing.tool || ''),
        command: String(data.command || input.command || existing.command || ''),
        args: Array.isArray(input.args) ? input.args.map(String) : (existing.args || []),
        reason: String(data.reason || existing.reason || 'Requires approval'),
        schemaVersion: Number(data.schemaVersion || data.schema_version || existing.schemaVersion || 1),
        intent: intent || existing.intent || null,
        approvalOptions,
        decisionId: String(data.decisionId || data.decision_id || existing.decisionId || ''),
        planHash: String(data.planHash || data.plan_hash || existing.planHash || ''),
        parserRevision: String(data.parserRevision || data.parser_revision || existing.parserRevision || ''),
        waitingFor: 'permission',
        timestamp: entry.timestamp || data.timestamp || existing.timestamp || '',
        transcriptPath: entry.__ctmFilePath || existing.transcriptPath || '',
        source: 'permission_request',
      });
      continue;
    }

    if (entry.partType === 'permission_resolved') {
      clearPermission(data);
      continue;
    }

    if (entry.partType === 'tool') {
      const state = String(data.state || '').toLowerCase();
      if (state === 'permission_allowed' || state === 'permission_denied') clearPermission(data);
    }
  }

  const values = Array.from(pending.values());
  if (!values.length) return null;
  values.sort((a, b) => messageTimeMs(a) - messageTimeMs(b));
  return values[values.length - 1] || null;
}

function findPendingMemdaPermission(filePath, options = {}) {
  const entries = readJsonlTailEntries(filePath, options.tailBytes || PENDING_PERMISSION_TAIL_BYTES);
  return pendingPermissionFromEntries(entries);
}

function findPendingMemdaPermissionInFiles(filePaths, options = {}) {
  const entries = [];
  const seen = new Set();
  let sequence = 0;
  for (const rawPath of Array.isArray(filePaths) ? filePaths : []) {
    const filePath = String(rawPath || '').trim();
    if (!filePath || seen.has(filePath)) continue;
    seen.add(filePath);
    for (const entry of readJsonlTailEntries(filePath, options.tailBytes || PENDING_PERMISSION_TAIL_BYTES)) {
      entries.push({
        ...entry,
        __ctmFilePath: filePath,
        __ctmSequence: sequence++,
      });
    }
  }
  if (!entries.length) return null;
  entries.sort((a, b) => {
    const byTime = messageTimeMs(a) - messageTimeMs(b);
    if (byTime) return byTime;
    return (a.__ctmSequence || 0) - (b.__ctmSequence || 0);
  });
  return pendingPermissionFromEntries(entries);
}

function cloneMessage(message) {
  const role = String(message?.role || message?.message?.role || '').trim();
  const content = role === 'assistant'
    ? normalizeMemdaDisplayContent(messageContent(message))
    : messageContent(message);
  const timestamp = messageTimestamp(message);
  const out = {
    role,
    content,
  };
  // Conversation-view: the entry reader stamped this once; a
  // whitelist clone that drops it leaves the prompt unstamped, and admission
  // refuses an unstamped user row.
  if (message?.provenance) out.provenance = String(message.provenance);
  if (timestamp) out.timestamp = timestamp;
  if (message?.created_at) out.created_at = message.created_at;
  // Branch-tree edges: carry the durable jsonl uuid + raw parentUuid through the merge so the
  // client can build the parentUuid tree. displayParentUuid (nearest displayed ancestor) is
  // computed post-merge in attachDisplayParents.
  // Normalize every durable provider/source identity into the canonical UUID
  // field before reconciliation. Otherwise cloneMessage would silently discard
  // a top-level messageId/message_uuid and the lossless merge could not alias it.
  const durableIdentity = durableMessageIdentity(message);
  if (durableIdentity) out.uuid = durableIdentity;
  const sourceSeq = Number(message?.sourceSeq);
  if (Number.isInteger(sourceSeq) && sourceSeq >= 0) out.sourceSeq = sourceSeq;
  if (message?.parentUuid !== undefined && message?.parentUuid !== null) out.parentUuid = message.parentUuid;
  if (message?.displayParentUuid !== undefined) out.displayParentUuid = message.displayParentUuid;
  const model = message?.model_id || message?.model || message?.message?.model || '';
  if (model) {
    out.model = model;
    out.model_id = model;
  }
  const latency = message?.latency_ms ?? message?.latencyMs;
  if (latency !== undefined && latency !== null) out.latency_ms = latency;
  if (Array.isArray(message?.toolCalls)) out.toolCalls = cloneToolCalls(message.toolCalls);
  if (Array.isArray(message?.tool_calls)) out.toolCalls = cloneToolCalls(message.tool_calls);
  if (message?.metadata) {
    try { out.metadata = JSON.parse(JSON.stringify(message.metadata)); } catch { out.metadata = message.metadata; }
  }
  if (message?.codingSummary) {
    // Whitelist clone — carry the pinned summary-card payload through the merge.
    try { out.codingSummary = JSON.parse(JSON.stringify(message.codingSummary)); } catch { out.codingSummary = message.codingSummary; }
  }
  if (message?.runtimeDiagnostic) {
    try { out.runtimeDiagnostic = JSON.parse(JSON.stringify(message.runtimeDiagnostic)); } catch { out.runtimeDiagnostic = message.runtimeDiagnostic; }
  }
  if (message?.liveActivity !== undefined) out.liveActivity = message.liveActivity;
  if (message?.agentLabel) out.agentLabel = message.agentLabel;
  if (message?.attachments) {
    try {
      out.attachments = typeof message.attachments === 'string'
        ? JSON.parse(message.attachments)
        : JSON.parse(JSON.stringify(message.attachments));
    } catch {
      out.attachments = message.attachments;
    }
  }
  return out;
}

function messageRichness(message) {
  let score = 0;
  if (message?.model || message?.model_id) score += 1;
  if (message?.latency_ms || message?.latencyMs) score += 1;
  if (Array.isArray(message?.toolCalls) && message.toolCalls.length) score += 5 + message.toolCalls.length;
  if (Array.isArray(message?.attachments) && message.attachments.length) score += 3 + message.attachments.length;
  return score;
}

function durableMessageIdentity(message) {
  if (!message || typeof message !== 'object') return '';
  const metadata = message.metadata && typeof message.metadata === 'object'
    ? message.metadata
    : {};
  return String(
    message.uuid
    || message.message_uuid
    || message.messageId
    || metadata.uuid
    || metadata.messageUuid
    || metadata.message_uuid
    || metadata.sourceKey
    || metadata.source_key
    || metadata.providerEventId
    || metadata.provider_event_id
    || ''
  ).trim();
}

function messageDisplayParentIdentity(message) {
  if (!message || typeof message !== 'object') return '';
  if (Object.prototype.hasOwnProperty.call(message, 'displayParentUuid')) {
    return String(message.displayParentUuid || '').trim();
  }
  return String(message.parentUuid || message.parent_uuid || '').trim();
}

function assertCompatibleIdentity(existing, candidate, identity) {
  const sameRole = String(existing?.role || '') === String(candidate?.role || '');
  const sameContent = String(existing?.content || '') === String(candidate?.content || '');
  const existingParent = messageDisplayParentIdentity(existing);
  const candidateParent = messageDisplayParentIdentity(candidate);
  const sameParent = !existingParent || !candidateParent || existingParent === candidateParent;
  if (sameRole && sameContent && sameParent) return;
  const error = new Error(`Conflicting Memda history payload for durable identity ${identity}`);
  error.code = 'MEMDA_HISTORY_IDENTITY_CONFLICT';
  error.identity = identity;
  throw error;
}

function mergeMemdaHistories(...inputs) {
  // Retain the historical options-shaped final argument for call compatibility;
  // merge correctness no longer depends on any time/content heuristic.
  if (inputs.length && inputs[inputs.length - 1] && !Array.isArray(inputs[inputs.length - 1])) inputs.pop();
  const mergedEntries = [];
  const indexByDurableIdentity = new Map();
  let ordinal = 0;

  for (const history of inputs) {
    if (!Array.isArray(history)) continue;
    for (const original of history) {
      const candidate = cloneMessage(original);
      if (!candidate.role || !candidate.content) continue;
      const candidateIdentity = durableMessageIdentity(candidate);
      // Same source or different source, the rule is identical: only one exact
      // non-empty durable identity may alias. UUID-less rows never enter the map.
      const existingIdx = candidateIdentity && indexByDurableIdentity.has(candidateIdentity)
        ? indexByDurableIdentity.get(candidateIdentity)
        : -1;
      if (existingIdx >= 0) {
        const existing = mergedEntries[existingIdx].message;
        if (candidateIdentity) assertCompatibleIdentity(existing, candidate, candidateIdentity);
        if (messageRichness(candidate) > messageRichness(existing)) {
          mergedEntries[existingIdx].message = {
            ...existing,
            ...candidate,
            timestamp: existing.timestamp || candidate.timestamp,
            created_at: existing.created_at || candidate.created_at,
          };
        }
        continue;
      }
      const insertedAt = mergedEntries.length;
      mergedEntries.push({ message: candidate, ordinal: ordinal++ });
      if (candidateIdentity) indexByDurableIdentity.set(candidateIdentity, insertedAt);
    }
  }

  mergedEntries.sort((a, b) => {
    const aMissingTimestamp = !messageTimestamp(a.message);
    const bMissingTimestamp = !messageTimestamp(b.message);
    if (aMissingTimestamp !== bMissingTimestamp) return aMissingTimestamp ? 1 : -1;
    const byTime = messageTimeMs(a.message) - messageTimeMs(b.message);
    if (byTime) return byTime;
    return a.ordinal - b.ordinal;
  });
  return mergedEntries.map((entry) => entry.message);
}

// Project the CTM-owned Memda jsonl into LLM context messages (Anthropic
// content-block shape) for seeding the NEXT interactive coding turn, so the
// agent reads its own conversation AND tool trail instead of starting blind.
//
// This is the Tier-2 (OpenCode-faithful) context: each assistant turn that ran
// tools becomes an `assistant` message with text + tool_use blocks followed by a
// `user` message carrying the matching tool_result blocks. Memda's
// buildInitialCodingMessages then validates the pairing, de-dupes the current
// prompt, and bounds the result to the context window — so this builder only
// needs to emit complete pairs and cap obviously-huge tool output.
//
// Only tool calls that carry an `id` can be paired into tool_use/tool_result;
// id-less tool entries (e.g. skill_loaded, or non-streaming providers) are
// folded into the assistant text as a one-line note so the information is not
// lost without risking an unpaired block.
// Keep only valid {role:'user'|'assistant', content} items and ensure the window
// begins with a user turn (Anthropic requires user-first; Memda re-validates too).
function _sanitizeCompactionBase(arr) {
  const out = [];
  for (const m of (Array.isArray(arr) ? arr : [])) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const content = m.content;
    if (typeof content === 'string') { if (content) out.push({ role: m.role, content }); }
    else if (Array.isArray(content) && content.length) out.push({ role: m.role, content });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

function buildMemdaLlmContextMessagesFromHistory(messages, {
  maxTurns = 40,
  maxResultChars = 4000,
  embeddedCompaction,
} = {}) {
  if (!Array.isArray(messages)) messages = [];

  if (_conversationV2HistoryEnforced()) {
    const projectTextOnly = (turns) => _sanitizeStoredMemdaHistory(turns)
      .map((message) => ({
        role: message.role,
        content: message.role === 'assistant'
          ? withPriorAnswerHeader(message.content)
          : message.content,
      }));
    if (embeddedCompaction) {
      const base = projectTextOnly(embeddedCompaction.data?.messages || []);
      if (base.length) {
        const after = messages.filter((message) => message?.uuid
          && embeddedCompaction.afterUuids?.has(message.uuid));
        return base.concat(projectTextOnly(after));
      }
    }
    const safe = _sanitizeStoredMemdaHistory(messages);
    const userIndexes = [];
    for (let index = 0; index < safe.length; index += 1) {
      if (safe[index].role === 'user') userIndexes.push(index);
    }
    const start = userIndexes.length > maxTurns
      ? userIndexes[userIndexes.length - maxTurns]
      : 0;
    return projectTextOnly(safe.slice(start));
  }

  const capResult = (value) => {
    const text = typeof value === 'string' ? value : (value == null ? '' : JSON.stringify(value));
    if (text.length <= maxResultChars) return text;
    return `${text.slice(0, maxResultChars)}\n[+${text.length - maxResultChars} chars truncated]`;
  };

  // Project internal (readMemdaCtmHistory) turns into paired Anthropic LLM shape.
  const projectTurns = (turns) => {
    const out = [];
    for (const m of turns) {
      const text = typeof m.content === 'string' ? m.content : extractText(m.content);
      if (m.role === 'user') {
        if (text) out.push({ role: 'user', content: text });
        continue;
      }
      // assistant
      const toolCalls = Array.isArray(m.toolCalls) ? m.toolCalls : [];
      const paired = toolCalls.filter((tc) => tc && tc.id);
      const idless = toolCalls.filter((tc) => tc && !tc.id && (tc.name || tc.summary));

      const noteLines = idless.map((tc) => `· ${tc.name || 'tool'}${tc.summary ? `: ${tc.summary}` : ''}`);
      const headText = [text, noteLines.join('\n')].filter(Boolean).join('\n');

      if (paired.length === 0) {
        if (headText) out.push({ role: 'assistant', content: withPriorAnswerHeader(headText) });
        continue;
      }
      const assistantBlocks = [];
      if (headText) assistantBlocks.push({ type: 'text', text: withPriorAnswerHeader(headText) });
      const resultBlocks = [];
      for (const tc of paired) {
        assistantBlocks.push({ type: 'tool_use', id: tc.id, name: tc.name || 'tool', input: tc.args || {} });
        resultBlocks.push({ type: 'tool_result', tool_use_id: tc.id, content: capResult(tc.output) });
      }
      out.push({ role: 'assistant', content: assistantBlocks });
      out.push({ role: 'user', content: resultBlocks });
    }
    return out;
  };

  // Durable compaction reset point (manual /compact): when the latest compaction
  // part carries the compacted messages, start from those plus ONLY the turns
  // logged after it — dropping the pre-compaction history. This is what makes the
  // agent's own /compact persist across interactive turns.
  const compaction = embeddedCompaction || null;
  if (compaction) {
    const base = _sanitizeCompactionBase(compaction.data.messages);
    if (base.length) {
      const afterTurns = messages.filter((m) => m
        && (m.role === 'user' || m.role === 'assistant')
        && m.uuid && compaction.afterUuids.has(m.uuid));
      return base.concat(projectTurns(afterTurns));
    }
  }

  // No compaction reset and no conversation turns → nothing to send.
  if (messages.length === 0) return [];

  // No compaction reset — keep only real conversation turns, then keep the last
  // `maxTurns` user turns, starting exactly on that user message (user-first).
  const convo = messages.filter((m) => m && (m.role === 'user' || m.role === 'assistant'));
  const userIdxs = [];
  for (let i = 0; i < convo.length; i += 1) if (convo[i].role === 'user') userIdxs.push(i);
  const startIdx = userIdxs.length > maxTurns ? userIdxs[userIdxs.length - maxTurns] : 0;
  return projectTurns(convo.slice(startIdx));
}

function buildMemdaLlmContextMessages(filePath, options = {}) {
  let source;
  try { source = readMemdaCtmTurnSource(filePath); } catch { return []; }
  return buildMemdaLlmContextMessagesFromHistory(source.history, {
    ...options,
    embeddedCompaction: source.embeddedCompaction,
  });
}

// Project the append-only display history to the single root→parent path used
// for a new turn. The request parent is the last durable message before the new
// user node; siblings and their descendants are deliberately unreachable.
function projectMemdaBranchMessages(messages, { parentUuid = null } = {}) {
  if (!Array.isArray(messages) || !messages.length || !parentUuid) return [];
  const byId = new Map();
  for (const message of messages) {
    if (message?.uuid) byId.set(String(message.uuid), message);
  }
  const projected = [];
  const seen = new Set();
  let cursor = String(parentUuid);
  while (cursor && byId.has(cursor) && !seen.has(cursor)) {
    seen.add(cursor);
    const message = byId.get(cursor);
    projected.push(message);
    const parent = message.displayParentUuid !== undefined
      ? message.displayParentUuid
      : message.parentUuid;
    cursor = parent == null ? '' : String(parent);
  }
  const branch = projected.reverse();
  return _conversationV2HistoryEnforced() ? _sanitizeStoredMemdaHistory(branch) : branch;
}

// Seed an explicit child session through a selected USER turn. The ancestor walk
// reaches the prompt; the turn also owns its latest direct assistant response.
// Later user turns and sibling prompt branches remain outside the child prefix.
function projectMemdaForkSeedMessages(messages, { sourceMessageId = null } = {}) {
  const prefix = projectMemdaBranchMessages(messages, { parentUuid: sourceMessageId });
  const boundary = prefix[prefix.length - 1];
  if (!boundary || boundary.role !== 'user' || String(boundary.uuid || '') !== String(sourceMessageId || '')) {
    return [];
  }
  let response = null;
  for (const message of Array.isArray(messages) ? messages : []) {
    const parent = message?.displayParentUuid !== undefined
      ? message.displayParentUuid
      : message?.parentUuid;
    if (message?.role === 'assistant' && String(parent || '') === String(sourceMessageId)) {
      response = _conversationV2HistoryEnforced()
        ? _sanitizeStoredMemdaMessage(message)
        : message;
    }
  }
  return response ? prefix.concat(response) : prefix;
}

function seedEditedForkPrompt(seedMessages, {
  sourceMessageId,
  replacementPrompt,
  replacementSourceMessageId,
} = {}) {
  if (replacementPrompt == null) return Array.isArray(seedMessages) ? seedMessages.slice() : [];
  const messages = Array.isArray(seedMessages) ? seedMessages : [];
  const boundaryIndex = messages.findIndex((message) => message?.role === 'user'
    && String(message.uuid || '') === String(sourceMessageId || ''));
  if (boundaryIndex < 0) return [];
  const original = messages[boundaryIndex];
  return messages.slice(0, boundaryIndex).concat({
    ...original,
    content: String(replacementPrompt),
    text: String(replacementPrompt),
    uuid: replacementSourceMessageId,
    // Intentional wall-clock: this seeds a NEW user prompt, not a replayed record.
    timestamp: Date.now(),
  });
}

const ROW_ATTACHMENT_REF_FIELDS = [
  'name', 'filename', 'mediaType', 'mimeType', 'url', 'path', 'file_path', 'id',
  'imageWidth', 'imageHeight', 'originalWidth', 'originalHeight', 'resizedForProvider', 'byteSize',
];

// Ref-only attachment projection for the durable row store. The row keeps the pointer fields the
// renderer and the composer's prompt-history recall need (label/url/path/filename) and never the
// base64 `data` payload — the server rehydrates bytes from disk on resend (_hydrateMemdaAttachments).
// Without this the render store drops the image entirely, so a reloaded session shows a bare
// "[Image #1]" bubble and Up-arrow recall strips the label with no chip to restore.
function attachmentRefsForRow(attachments) {
  let list = attachments;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { return []; }
  }
  if (!Array.isArray(list)) return [];
  const refs = [];
  list.forEach((attachment, index) => {
    if (!attachment || typeof attachment !== 'object') return;
    const ref = {
      type: attachment.type || 'image',
      label: attachment.label || `[Image #${index + 1}]`,
    };
    for (const key of ROW_ATTACHMENT_REF_FIELDS) {
      const value = attachment[key];
      if (value !== undefined && value !== null && value !== '') ref[key] = value;
    }
    if (ref.url || ref.path || ref.file_path || ref.filename || ref.name) refs.push(ref);
  });
  return refs;
}

// Map a merged Memda history into the shape the session-view renderer consumes (content + model_id
// + latency + the parentUuid tree edges its branch projection needs). Kept in this module — NOT
// inline in server.js — so the read-pool worker can run it off the main loop when building the
// one review-shaped projection for the durable session_message_rows render
// store. The structured Memda delta importer shapes through here so the store has a single schema —
// and so metadata (turnSegments etc.) can never be dropped by a divergent copy.
function memdaHistoryForReview(history, options = {}) {
  const ordinalOffset = Math.max(0, Number(options.ordinalOffset) || 0);
  return (Array.isArray(history) ? history : []).map((m, index) => {
    const persistedOrdinal = Number(m?.sourceSeq ?? m?.metadata?.memdaSourceOrdinal);
    const sourceOrdinal = Number.isInteger(persistedOrdinal) && persistedOrdinal >= 0
      ? persistedOrdinal : ordinalOffset + index;
    const projected = {
      role: m.role,
      text: m.role === 'assistant'
        ? normalizeMemdaDisplayContent(m.content || m.text || '')
        : (m.content || m.text || ''),
      timestamp: m.timestamp || m.created_at || m.createdAt || 0,
      model: m.model_id || m.model || '',
      toolCalls: Array.isArray(m.toolCalls) ? cloneToolCalls(m.toolCalls) : [],
      metadata: m.uuid
        ? (m.metadata || undefined)
        : { ...(m.metadata || {}), memdaSourceOrdinal: Number(m.metadata?.memdaSourceOrdinal ?? sourceOrdinal) },
      sourceSeq: sourceOrdinal,
      // Conversation-view: this projection is what the durable
      // importer admits, so it has to carry the provenance the entry reader
      // decided -- dropping it here loses every Memda prompt at admission.
      ...(m.provenance ? { provenance: String(m.provenance) } : {}),
      liveActivity: !!m.liveActivity,
      runtimeDiagnostic: !!m.runtimeDiagnostic,
      agentLabel: m.agentLabel || undefined,
      uuid: m.uuid || undefined,
      parentUuid: m.parentUuid != null ? m.parentUuid : undefined,
    };
    if (m.displayParentUuid !== undefined) projected.displayParentUuid = m.displayParentUuid;
    const attachmentRefs = attachmentRefsForRow(m.attachments);
    if (attachmentRefs.length) projected.attachments = attachmentRefs;
    return projected;
  });
}

function parseMemdaAppendChunk(chunk, options = {}) {
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk || '');
  if (buffer.length === 0 || buffer[buffer.length - 1] !== 0x0a) {
    return { safe: false, reason: 'partial-line', messages: [] };
  }
  const entries = [];
  for (const rawLine of buffer.toString('utf8').split('\n')) {
    if (!rawLine.trim()) continue;
    let entry;
    try { entry = JSON.parse(rawLine); } catch { return { safe: false, reason: 'invalid-json', messages: [] }; }
    entries.push(entry);
  }
  if (!entries.length || entries[0]?.type !== 'user') {
    return { safe: false, reason: 'not-turn-boundary', messages: [] };
  }
  let turnOpen = false;
  for (const entry of entries) {
    if (isPartRecordType(entry?.type) && [
      'permission_request', 'permission_resolved', 'compaction', 'context_snapshot',
    ].includes(entry.partType)) {
      return { safe: false, reason: 'cross-prefix-event', messages: [] };
    }
    if (entry?.type === 'user') {
      if (turnOpen) return { safe: false, reason: 'unclosed-turn', messages: [] };
      turnOpen = true;
    } else if (entry?.type === 'assistant') {
      if (!turnOpen) return { safe: false, reason: 'orphan-assistant', messages: [] };
      turnOpen = false;
    }
  }
  if (turnOpen || entries.at(-1)?.type !== 'assistant') {
    return { safe: false, reason: 'open-turn', messages: [] };
  }
  const lastMessageUuid = String(options.lastMessageUuid || '');
  if (lastMessageUuid && String(entries[0]?.parentUuid || '') !== lastMessageUuid) {
    return { safe: false, reason: 'parent-mismatch', messages: [] };
  }
  const state = _newMemdaParseState();
  _memdaFoldChunk(state, buffer);
  if (state.partialTail.length) return { safe: false, reason: 'partial-line', messages: [] };
  const history = _memdaFinishHistory(state);
  if (!history.length || history.some((message) => message?.liveActivity)) {
    return { safe: false, reason: 'unstable-projection', messages: [] };
  }
  if (lastMessageUuid && history[0] && history[0].parentUuid === lastMessageUuid) {
    history[0].displayParentUuid = lastMessageUuid;
  }
  const messages = memdaHistoryForReview(history, { ordinalOffset: options.ordinalOffset });
  return {
    safe: true,
    messages,
    lastMessageUuid: String(messages.at(-1)?.uuid || lastMessageUuid),
  };
}
// @a4-epilogue-begin
srv.$provide({
  get _compactMemdaCheckpoint() { return _compactMemdaCheckpoint; },
  get foldMemdaIncrementalDelta() { return foldMemdaIncrementalDelta; },
  get readMemdaCtmHistory() { return readMemdaCtmHistory; },
  get readMemdaOpenTurnActivity() { return readMemdaOpenTurnActivity; },
  get readMemdaCtmTurnSource() { return readMemdaCtmTurnSource; },
  get attachDisplayParents() { return attachDisplayParents; },
  get normalizeWhitespace() { return normalizeWhitespace; }, get messageTimeMs() { return messageTimeMs; },
  get findPendingMemdaPermission() { return findPendingMemdaPermission; },
  get findPendingMemdaPermissionInFiles() { return findPendingMemdaPermissionInFiles; },
  get mergeMemdaHistories() { return mergeMemdaHistories; },
  get buildMemdaLlmContextMessagesFromHistory() { return buildMemdaLlmContextMessagesFromHistory; },
  get buildMemdaLlmContextMessages() { return buildMemdaLlmContextMessages; },
  get projectMemdaBranchMessages() { return projectMemdaBranchMessages; },
  get projectMemdaForkSeedMessages() { return projectMemdaForkSeedMessages; },
  get seedEditedForkPrompt() { return seedEditedForkPrompt; },
  get attachmentRefsForRow() { return attachmentRefsForRow; },
  get memdaHistoryForReview() { return memdaHistoryForReview; },
  get parseMemdaAppendChunk() { return parseMemdaAppendChunk; },
}, 'fffffffffffffffffff');
}; // @a4-epilogue-end
