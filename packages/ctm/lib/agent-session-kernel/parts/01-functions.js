'use strict';
const S = require('../state');
const crypto = require('crypto');
const CANONICAL_EVENT_TYPE = 'canonical_ui_event';
const SCHEMA_VERSION = 2;
const MAX_EVENT_IDENTITIES_PER_SESSION = 10000;
const MAX_PENDING_CANONICAL_RETRIES = 256;
const MAX_GAP_DIAGNOSTIC_IDENTITIES = 1000;
const CLIENT_MESSAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const _INPUT_STATUS_TYPE_RE = /^input\.(accepted|delivered|confirmed|failed)$/;



function configureDegradedDiagnostics({ isDegraded, recordDiagnostic } = {}) {
  S._isOwnerDegraded = typeof isDegraded === 'function' ? isDegraded : () => false;
  S._diagnosticFallback = typeof recordDiagnostic === 'function' ? recordDiagnostic : null;
}

function _hash(value) {
  return crypto.createHash('sha1').update(String(value || '')).digest('hex').slice(0, 20);
}

function _cleanType(value) {
  return String(value || '').trim().toLowerCase().replace(/[ _-]+/g, '.');
}

function normalizeClientMessageId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return CLIENT_MESSAGE_ID_RE.test(id) ? id : '';
}

function _boundedProviderData(value, limit = 32 * 1024) {
  if (!value || typeof value !== 'object') return undefined;
  try {
    const serialized = JSON.stringify(value);
    if (serialized.length <= limit) return value;
    return { truncated: true, originalBytes: Buffer.byteLength(serialized), preview: serialized.slice(0, limit) };
  } catch (_) {
    return { truncated: true, error: 'provider_data_not_serializable' };
  }
}

function _fallbackIdentityValue(event, identity, names) {
  const data = event.data || {};
  for (const name of names) {
    const value = identity[name] ?? event[name] ?? data[name];
    if (value !== undefined && value !== null && String(value).trim()) return String(value).trim();
  }
  return '';
}

function _eventId(event = {}, identity = {}) {
  const data = event.data || {};
  const explicit = String(event.eventId || event.event_id || event.id || event.uuid || data.eventId || data.id || '');
  if (explicit) return explicit;
  const sessionId = _fallbackIdentityValue(event, identity, ['sessionId', 'session_id']);
  const source = _fallbackIdentityValue(event, identity, ['source', 'adapter']) || 'session-stream';
  const rawType = _cleanType(_fallbackIdentityValue(event, identity, ['rawType', 'eventType', 'type', 'kind'])) || 'message.completed';
  const providerRowId = _fallbackIdentityValue(event, identity, [
    'providerRowId', 'provider_row_id', 'rowId', 'row_id', 'sourceRowId', 'source_row_id',
  ]);
  const offset = _fallbackIdentityValue(event, identity, [
    'offset', 'sourceOffset', 'source_offset', 'byteOffset', 'byte_offset', 'recordIndex',
  ]) || (Number(event.seq) > 0 ? String(event.seq) : '0');
  return `agent-event-${_hash(JSON.stringify([sessionId, source, rawType, providerRowId || offset]))}`;
}

function canonicalizeStreamEvent(event = {}, identity = {}) {
  const rawType = _cleanType(event.eventType || event.type || event.kind || event.data?.type);
  const data = { ...(event.data || {}) };
  const sessionId = String(event.sessionId || event.session_id || identity.sessionId || '');
  const source = String(event.source || event.adapter || data.source || identity.source || 'session-stream');
  const sourceIds = event.ids && typeof event.ids === 'object' ? event.ids : {};
  const ids = {
    turnId: event.turnId || event.turn_id || sourceIds.turnId || sourceIds.turn_id || data.turnId || data.turn_id || '',
    messageId: event.messageId || event.message_id || sourceIds.messageId || sourceIds.message_id || data.messageId || data.message_id || event.uuid || '',
    toolCallId: event.toolCallId || event.tool_call_id || sourceIds.toolCallId || sourceIds.tool_call_id || data.toolCallId || data.tool_call_id || '',
    approvalId: event.approvalId || event.approval_id || sourceIds.approvalId || sourceIds.approval_id || data.approvalId || data.approval_id || '',
    artifactId: event.artifactId || event.artifact_id || sourceIds.artifactId || sourceIds.artifact_id || data.artifactId || data.artifact_id || '',
    taskId: event.taskId || event.task_id || sourceIds.taskId || sourceIds.task_id || data.taskId || data.task_id || '',
  };
  let type = rawType || 'message.completed';
  if (/^(user|human)$/.test(rawType)) type = 'message.completed';
  else if (/^(assistant|assistant.message|message)$/.test(rawType)) type = 'message.completed';
  else if (/assistant.delta|content.delta|message.delta/.test(rawType)) type = 'message.delta';
  else if (/^tool[._](start|started|call|use)$/.test(rawType)) type = 'tool.started';
  else if (/^tool[._](update|progress|delta)$/.test(rawType)) type = 'tool.updated';
  else if (/^tool[._](complete|completed|result)$/.test(rawType)) type = 'tool.completed';
  else if (/^tool[._](fail|failed|error)$/.test(rawType)) type = 'tool.failed';
  else if (/^turn[._]complete$/.test(rawType)) type = 'turn.completed';
  else if (/permission.request|approval.request/.test(rawType)) type = 'approval.requested';
  else if (/permission.resolve|approval.resolve/.test(rawType)) type = 'approval.resolved';
  else if (/permission.expire|approval.expire/.test(rawType)) type = 'approval.expired';
  else if (/^(final|result)$/.test(rawType)) {
    type = 'message.completed';
    data.isFinal = true;
  }
  if (!ids.messageId && /^message\./.test(type) && event.id) {
    ids.messageId = String(event.id);
  }
  const role = String(event.role || data.role || (/^user|human/.test(rawType) ? 'user' : 'assistant'));
  const text = String(event.text != null ? event.text : (event.content != null ? event.content :
    (data.text != null ? data.text : (data.content != null ? data.content : ''))));
  return {
    schemaVersion: SCHEMA_VERSION,
    id: _eventId(event, { ...identity, sessionId, source, rawType: identity.rawType || rawType }),
    seq: Number.isFinite(Number(event.seq)) ? Number(event.seq) : 0,
    sessionId,
    providerSessionId: String(event.providerSessionId || event.provider_session_id || event.agentSessionId || ''),
    type,
    source,
    fidelity: String(event.fidelity || data.fidelity || 'derived'),
    role,
    text,
    timestamp: event.timestamp || event.createdAt || event.created_at || Date.now(),
    ids,
    data: {
      ...data,
      ...(event.name || event.toolName ? { toolName: event.name || event.toolName } : {}),
      ids,
    },
    providerData: _boundedProviderData(event.providerData),
  };
}

function buildStreamInitPayload(options = {}) {
  const afterSeq = Math.max(0, Number(options.afterSeq || 0) || 0);
  const available = (Array.isArray(options.events) ? options.events : [])
    .filter((event) => event && Number.isFinite(Number(event.seq)) && Number(event.seq) > 0)
    .slice()
    .sort((left, right) => Number(left.seq) - Number(right.seq));
  const events = available.filter((event) => Number(event.seq) > afterSeq);
  const lastSeq = available.reduce((highWater, event) => Math.max(highWater, Number(event.seq)), 0);
  const gapTooLarge = afterSeq > 0 && events.length > 0 && Number(events[0].seq) > afterSeq + 1;
  return {
    type: 'stream-init',
    sessionId: String(options.sessionId || ''),
    ctmSessionId: String(options.ctmSessionId || ''),
    events,
    lastSeq,
    ...(gapTooLarge ? { gap: 'gap_too_large' } : {}),
  };
}

function canonicalizeProviderRecords(provider, records, options = {}) {
  const context = {
    provider: String(provider || ''),
    sessionId: String(options.sessionId || ''),
    toolNames: Object.create(null),
    index: 0,
  };
  let sequence = Math.max(0, Number(options.startSeq || 0) || 0);
  const out = [];
  const input = Array.isArray(records) ? records : [];
  for (let recordIndex = 0; recordIndex < input.length; recordIndex += 1) {
    const raw = input[recordIndex];
    context.index = recordIndex;
    const translated = S.translateProviderRecord(provider, raw, context);
    for (let candidateIndex = 0; candidateIndex < translated.length; candidateIndex += 1) {
      const candidate = translated[candidateIndex];
      sequence += 1;
      const fallbackMarker = /^fallback(?::(.+))?$/.exec(String(candidate.id || ''));
      const needsFallback = !candidate.id || !!fallbackMarker;
      const providerRowId = String(raw?.providerRowId || raw?.provider_row_id || raw?.rowId || raw?.row_id ||
        raw?.sourceRowId || raw?.source_row_id || '').trim();
      const baseOffset = Math.max(0, Number(options.startOffset || 0) || 0) + recordIndex;
      const discriminator = fallbackMarker?.[1] || (translated.length > 1 ? String(candidateIndex) : '');
      const stableRowIdentity = `${providerRowId || baseOffset}${discriminator ? `:${discriminator}` : ''}`;
      out.push(canonicalizeStreamEvent({
        ...candidate,
        ...(needsFallback ? { id: '' } : {}),
        seq: Number(candidate.seq || 0) || sequence,
        sessionId: candidate.sessionId || options.sessionId || '',
        providerSessionId: candidate.providerSessionId || options.providerSessionId || '',
      }, {
        sessionId: candidate.sessionId || options.sessionId || '',
        source: candidate.source || '',
        rawType: raw?.eventType || raw?.type || raw?.kind || '',
        ...(providerRowId ? { providerRowId: stableRowIdentity } : { offset: stableRowIdentity }),
      }));
    }
  }
  return out;
}

function canonicalizeRuntimeEvent(row = {}) {
  const payload = row.payload || {};
  const type = _cleanType(row.type || row.event_type);
  if (type === S._CANONICAL_EVENT_TYPE_CLEANED) return payload.event || payload;
  // db.js persists an allowlisted input.<status> canonical event with `event_type` set
  // to the INNER status type directly (not the CANONICAL_EVENT_TYPE wrapper — see db.js
  // `_canonicalInputStatusType`/`_appendRuntimeEventOnHandle`), because ctm_runtime_events has
  // no payload column to carry a nested `{event: {...}}` object through. The minimized payload
  // it round-trips is `{source: clientMessageId}` (lib/runtime-events-read.js
  // `_fixedMetricPayload` maps the `source` column back into `payload.source`). Reconstruct the
  // canonical shape directly from the stored type name instead of defaulting to input.failed.
  if (_INPUT_STATUS_TYPE_RE.test(type)) {
    // seq: input.<status> rows are not part of the wrapper's sequenced stream (they never went
    // through the seq reservation in recordCanonicalEvent — see _canonicalInputStatusType), but
    // replayCanonicalEvents' afterSeq filter treats a missing/zero seq as "already seen" and
    // would silently drop every one of these. The row's own autoincrement id is monotonic per
    // session-independent insert order, which is enough to make these show up and sort sanely.
    return {
      id: row.eventId || row.event_id,
      seq: Number(row.id) || 0,
      type,
      data: { clientMessageId: payload.source || payload.clientMessageId || '' },
    };
  }
  if (type === 'user.input') {
    return { id: row.eventId || row.event_id, type: 'input.accepted', data: {
      clientMessageId: payload.inputId || payload.clientMessageId || '', text: payload.text || '',
      attachments: payload.attachments || [], source: payload.source || '',
    } };
  }
  if (type === 'input.status') {
    const result = String(payload.result || 'delivered');
    return { id: row.eventId || row.event_id, type: result === 'delivered' ? 'input.delivered' :
      (result === 'confirmed' ? 'input.confirmed' : 'input.failed'), data: {
      clientMessageId: payload.inputId || payload.clientMessageId || '', result, reason: payload.reason || '',
    } };
  }
  return null;
}

// An input.<status> confirmation is stored under ITS OWN literal event_type (not the
// CANONICAL_EVENT_TYPE wrapper — see db.js `_canonicalInputStatusType`), so it needs its own
// eventType-filtered read alongside the wrapper's. Each is a small, bounded, indexed
// (ctm_session_id, event_type, id) lookup — see db.js idx_ctm_runtime_events_session_type.
function _canonicalRows(db, sessionId) {
  if (!db || typeof db.listRuntimeEvents !== 'function') return [];
  const wrapperRows = db.listRuntimeEvents(sessionId, {
    limit: MAX_EVENT_IDENTITIES_PER_SESSION,
    eventType: CANONICAL_EVENT_TYPE,
    newestFirst: true,
  });
  const inputStatusRows = S._INPUT_STATUS_TYPES.flatMap((eventType) => db.listRuntimeEvents(sessionId, {
    limit: MAX_EVENT_IDENTITIES_PER_SESSION,
    eventType,
    newestFirst: true,
  }));
  return [...wrapperRows, ...inputStatusRows]
    .filter((row) => {
      const cleaned = _cleanType(row.type || row.event_type);
      return cleaned === S._CANONICAL_EVENT_TYPE_CLEANED || _INPUT_STATUS_TYPE_RE.test(cleaned);
    })
    .sort((left, right) => {
      const leftEvent = (left.payload || {}).event || {};
      const rightEvent = (right.payload || {}).event || {};
      return Number(leftEvent.seq || left.id || 0) - Number(rightEvent.seq || right.id || 0);
    });
}

function _rememberEvent(events, event) {
  if (!event || !event.id) return;
  events.set(String(event.id), event);
  while (events.size > MAX_EVENT_IDENTITIES_PER_SESSION) {
    events.delete(events.keys().next().value);
  }
}

function _sessionEventCache(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return new Map();
  let events = S._eventBySession.get(id);
  if (events) {
    S._eventBySession.delete(id);
    S._eventBySession.set(id, events);
  } else {
    events = new Map();
    S._eventBySession.set(id, events);
  }
  if (!S._sequenceBySession.has(id)) S._sequenceBySession.set(id, 0);
  while (S._eventBySession.size > S.MAX_CACHED_SESSIONS) {
    const evicted = S._eventBySession.keys().next().value;
    S._eventBySession.delete(evicted);
    S._sequenceBySession.delete(evicted);
    _clearSessionRetryState(evicted);
  }
  return events;
}

function _lastSequence(sessionId) {
  _sessionEventCache(sessionId);
  return S._sequenceBySession.get(sessionId) || 0;
}

function _isNativeFidelityUpgrade(current, candidate) {
  return current?.fidelity === 'inferred' && candidate?.fidelity === 'native';
}

function _clearSessionRetryState(sessionId) {
  const prefix = `${sessionId}\u001f`;
  for (const key of S._pendingCanonicalRetries.keys()) {
    if (key.startsWith(prefix)) S._pendingCanonicalRetries.delete(key);
  }
  for (const key of S._reportedSequenceGaps) {
    if (key.startsWith(prefix)) S._reportedSequenceGaps.delete(key);
  }
}

function _rememberReportedGap(key) {
  S._reportedSequenceGaps.add(key);
  while (S._reportedSequenceGaps.size > MAX_GAP_DIAGNOSTIC_IDENTITIES) {
    S._reportedSequenceGaps.delete(S._reportedSequenceGaps.values().next().value);
  }
}

function _reportSequenceGap(db, sessionId, event, error) {
  const key = `${sessionId}\u001f${event.id}`;
  if (S._reportedSequenceGaps.has(key)) return;
  _rememberReportedGap(key);
  const details = {
    eventId: event.id,
    seq: Number(event.seq || 0),
    source: event.source || '',
    error: String(error?.message || error || 'owner mutation failed').slice(0, 500),
  };
  if (S._isOwnerDegraded()) {
    // Cut the feedback edge: do not dispatch into the wedged queue. The
    // in-memory ring buffer still serves the live UI; only the
    // durable owner-mutation write is skipped while degraded.
    if (S._diagnosticFallback) {
      try {
        S._diagnosticFallback(sessionId, 'agent-web-seq-gap', details);
      } catch (fallbackError) {
        console.error('[agent-web] sequence-gap fallback diagnostic failed:', fallbackError?.message || fallbackError);
      }
    }
    return;
  }
  try {
    S.dispatchOwnerMutation(db, 'addSessionDiagnostic', [
      sessionId, 'agent-web-seq-gap', details,
    ], 'agent-web-seq-gap');
  } catch (diagnosticError) {
    console.error('[agent-web] sequence-gap diagnostic failed:', diagnosticError?.message || diagnosticError);
  }
}

function _applyStoredCanonicalEvent(sessionId, eventCache, fallback, row) {
  if (S._eventBySession.get(sessionId) !== eventCache) return;
  const resolved = row && row.payload && row.payload.event;
  if (resolved) _rememberEvent(eventCache, resolved);
  S._sequenceBySession.set(sessionId, Math.max(_lastSequence(sessionId), Number(resolved?.seq || fallback.seq)));
}

function _retryCanonicalWrite(db, sessionId, eventCache, sequenced, writePayload, firstError) {
  if (S._eventBySession.get(sessionId) !== eventCache) return;
  const retryKey = `${sessionId}\u001f${sequenced.id}`;
  if (S._pendingCanonicalRetries.has(retryKey)) return;
  if (S._pendingCanonicalRetries.size >= MAX_PENDING_CANONICAL_RETRIES) {
    _reportSequenceGap(db, sessionId, sequenced, firstError || new Error('canonical retry queue full'));
    return;
  }
  S._pendingCanonicalRetries.set(retryKey, true);
  const onSuccess = (row) => {
    S._pendingCanonicalRetries.delete(retryKey);
    _applyStoredCanonicalEvent(sessionId, eventCache, sequenced, row);
  };
  const onFailure = (error) => {
    S._pendingCanonicalRetries.delete(retryKey);
    if (S._eventBySession.get(sessionId) !== eventCache) return;
    _reportSequenceGap(db, sessionId, sequenced, error || firstError);
  };
  let retry;
  try {
    retry = S.dispatchOwnerMutation(db, 'appendRuntimeEvent', [writePayload], 'agent-ui-canonical-event-retry');
  } catch (error) {
    onFailure(error);
    return;
  }
  if (S.isPromiseLike(retry)) Promise.resolve(retry).then(onSuccess, onFailure);
  else onSuccess(retry);
}

function hydrateCanonicalEventCache(sessionId, rowsOrEvents = []) {
  const id = String(sessionId || '').trim();
  if (!id) return { sessionId: '', events: 0, lastSeq: 0 };
  const events = _sessionEventCache(id);
  let lastSeq = _lastSequence(id);
  for (const rowOrEvent of Array.isArray(rowsOrEvents) ? rowsOrEvents : []) {
    const event = rowOrEvent && rowOrEvent.payload
      ? rowOrEvent.payload.event
      : rowOrEvent;
    if (!event || !event.id) continue;
    _rememberEvent(events, event);
    lastSeq = Math.max(lastSeq, Number(event.seq || 0));
  }
  S._sequenceBySession.set(id, lastSeq);
  return { sessionId: id, events: events.size, lastSeq };
}

function recordCanonicalEvent(db, sessionId, event, options = {}) {
  if (!db || typeof db.appendRuntimeEvent !== 'function' || !sessionId) return null;
  sessionId = String(sessionId);
  const canonical = canonicalizeStreamEvent({ ...event, sessionId: event.sessionId || sessionId }, options.identity || {});
  const eventCache = _sessionEventCache(sessionId);
  const cached = eventCache.get(canonical.id);
  const idempotencyKey = `agent-ui:${sessionId}:${canonical.id}`;
  if (cached) {
    if (!_isNativeFidelityUpgrade(cached, canonical)) return cached;
    const upgraded = { ...canonical, seq: cached.seq };
    _rememberEvent(eventCache, upgraded);
    const upgradeRow = S.dispatchOwnerMutation(db, 'appendRuntimeEvent', [{
      eventId: `agent-ui-${_hash(sessionId + ':' + canonical.id)}`,
      idempotencyKey,
      ctmSessionId: sessionId,
      agentSessionId: options.agentSessionId || event.agentSessionId || event.sessionId || '',
      turnId: canonical.ids.turnId || '',
      adapter: options.adapter || 'unknown',
      type: CANONICAL_EVENT_TYPE,
      payload: { event: upgraded, schemaVersion: SCHEMA_VERSION },
      createdAtMs: Number(event.timestamp || event.createdAt || 0) || Date.now(),
    }], 'agent-ui-fidelity-upgrade');
    if (S.isPromiseLike(upgradeRow)) {
      Promise.resolve(upgradeRow).then((resolvedRow) => {
        if (S._eventBySession.get(sessionId) !== eventCache) return;
        const resolved = resolvedRow && resolvedRow.payload && resolvedRow.payload.event;
        if (resolved?.fidelity === 'native') _rememberEvent(eventCache, resolved);
      }).catch(() => {
        if (S._eventBySession.get(sessionId) !== eventCache) return;
        if (eventCache.get(canonical.id) === upgraded) _rememberEvent(eventCache, cached);
      });
      return upgraded;
    }
    const storedUpgrade = upgradeRow && upgradeRow.payload && upgradeRow.payload.event;
    if (storedUpgrade?.fidelity === 'native') _rememberEvent(eventCache, storedUpgrade);
    return storedUpgrade?.fidelity === 'native' ? storedUpgrade : upgraded;
  }
  const seq = _lastSequence(sessionId) + 1;
  const sequenced = { ...canonical, seq };
  // Reserve the identity and sequence before dispatch. The primary process
  // persists through an asynchronous DB-owner client, and the same stream
  // event can fan out to multiple WebSocket subscribers before that Promise
  // settles. This reservation gives every subscriber the same canonical seq.
  _rememberEvent(eventCache, sequenced);
  S._sequenceBySession.set(sessionId, seq);
  const writePayload = {
    eventId: `agent-ui-${_hash(sessionId + ':' + canonical.id)}`,
    idempotencyKey,
    ctmSessionId: sessionId,
    agentSessionId: options.agentSessionId || event.agentSessionId || event.sessionId || '',
    turnId: canonical.ids.turnId || '',
    adapter: options.adapter || 'unknown',
    type: CANONICAL_EVENT_TYPE,
    payload: { event: sequenced, schemaVersion: SCHEMA_VERSION },
    createdAtMs: Number(event.timestamp || event.createdAt || 0) || Date.now(),
  };
  let row;
  try {
    row = S.dispatchOwnerMutation(db, 'appendRuntimeEvent', [writePayload], 'agent-ui-canonical-event');
  } catch (error) {
    _retryCanonicalWrite(db, sessionId, eventCache, sequenced, writePayload, error);
    return sequenced;
  }
  if (S.isPromiseLike(row)) {
    Promise.resolve(row).then((resolvedRow) => {
      if (S._eventBySession.get(sessionId) !== eventCache) return;
      const resolved = resolvedRow && resolvedRow.payload && resolvedRow.payload.event;
      if (!resolved) return;
      _rememberEvent(eventCache, resolved);
      S._sequenceBySession.set(sessionId, Math.max(_lastSequence(sessionId), Number(resolved.seq || seq)));
    }).catch((error) => {
      if (S._eventBySession.get(sessionId) !== eventCache) return;
      _retryCanonicalWrite(db, sessionId, eventCache, sequenced, writePayload, error);
    });
    return sequenced;
  }
  const stored = row && row.payload && row.payload.event ? row.payload.event : sequenced;
  _rememberEvent(eventCache, stored);
  S._sequenceBySession.set(sessionId, Math.max(_lastSequence(sessionId), Number(stored.seq || seq)));
  return stored;
}

function replayCanonicalEvents(db, sessionId, options = {}) {
  const afterSeq = Math.max(0, Number(options.afterSeq || 0) || 0);
  const limit = Math.max(1, Math.min(Number(options.limit || 1000) || 1000, 10000));
  const rows = _canonicalRows(db, sessionId);
  // The wrapper type carries its canonical event pre-built at `payload.event`; an unwrapped
  // input.<status> row has no `.event` — reconstruct it via canonicalizeRuntimeEvent.
  const all = rows.map((row) => (
    _cleanType(row.type || row.event_type) === S._CANONICAL_EVENT_TYPE_CLEANED
      ? (row.payload || {}).event
      : canonicalizeRuntimeEvent(row)
  )).filter(Boolean);
  const adapter = rows.slice().reverse().map((row) => String(row.adapter || '').trim().toLowerCase())
    .find((value) => value && value !== 'unknown') || '';
  const availableFirst = all.length ? Number(all[0].seq || 0) : 0;
  const filtered = all.filter((event) => Number(event.seq || 0) > afterSeq).slice(0, limit);
  const lastSeq = all.length ? Number(all[all.length - 1].seq || 0) : 0;
  return {
    sessionId,
    adapter,
    schemaVersion: SCHEMA_VERSION,
    events: filtered,
    lastSeq,
    hasMore: filtered.length > 0 && Number(filtered[filtered.length - 1].seq || 0) < lastSeq,
    gap: afterSeq && availableFirst > afterSeq + 1 ? { expected: afterSeq + 1, available: availableFirst } : null,
  };
}

function resetSequenceCache() {
  S._sequenceBySession.clear();
  S._eventBySession.clear();
  S._pendingCanonicalRetries.clear();
  S._reportedSequenceGaps.clear();
}

function forgetSession(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return false;
  const forgotten = S._eventBySession.delete(id);
  S._sequenceBySession.delete(id);
  _clearSessionRetryState(id);
  return forgotten;
}

function hasSessionCache(sessionId) {
  return S._eventBySession.has(String(sessionId || '').trim());
}

function getCacheStats() {
  return {
    cap: S.MAX_CACHED_SESSIONS,
    eventSessions: S._eventBySession.size,
    sequenceSessions: S._sequenceBySession.size,
    pendingRetries: S._pendingCanonicalRetries.size,
    reportedGaps: S._reportedSequenceGaps.size,
  };
}
exports.configureDegradedDiagnostics = configureDegradedDiagnostics;
exports._hash = _hash;
exports._cleanType = _cleanType;
exports.normalizeClientMessageId = normalizeClientMessageId;
exports._boundedProviderData = _boundedProviderData;
exports._fallbackIdentityValue = _fallbackIdentityValue;
exports._eventId = _eventId;
exports.canonicalizeStreamEvent = canonicalizeStreamEvent;
exports.buildStreamInitPayload = buildStreamInitPayload;
exports.canonicalizeProviderRecords = canonicalizeProviderRecords;
exports.canonicalizeRuntimeEvent = canonicalizeRuntimeEvent;
exports._canonicalRows = _canonicalRows;
exports._rememberEvent = _rememberEvent;
exports._sessionEventCache = _sessionEventCache;
exports._lastSequence = _lastSequence;
exports._isNativeFidelityUpgrade = _isNativeFidelityUpgrade;
exports._clearSessionRetryState = _clearSessionRetryState;
exports._rememberReportedGap = _rememberReportedGap;
exports._reportSequenceGap = _reportSequenceGap;
exports._applyStoredCanonicalEvent = _applyStoredCanonicalEvent;
exports._retryCanonicalWrite = _retryCanonicalWrite;
exports.hydrateCanonicalEventCache = hydrateCanonicalEventCache;
exports.recordCanonicalEvent = recordCanonicalEvent;
exports.replayCanonicalEvents = replayCanonicalEvents;
exports.resetSequenceCache = resetSequenceCache;
exports.forgetSession = forgetSession;
exports.hasSessionCache = hasSessionCache;
exports.getCacheStats = getCacheStats;
