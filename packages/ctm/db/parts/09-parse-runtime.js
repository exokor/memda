const S = require('../state');
const writeLock = require('./03-write-lock');
const crypto = require('crypto');
const _CANONICAL_UI_EVENT_TYPE = 'canonical_ui_event';
const _INPUT_STATUS_EVENT_TYPE_RE = /^input\.(accepted|delivered|confirmed|failed)$/;
const _RUNTIME_EVENT_DROP_PATTERN = /(?:agent_ui|canonical_ui|assistant_message|user_input|message_delta|reasoning|thinking|tool|function|command|permission|approval)/i;



// Delegates to lib/runtime-events-read so db.js and the read-pool worker (readRuntimeThreadHistory
// op) use byte-identical row→event parsing — parity by construction, same idiom as
// getSessionMessagesArray's delegation to lib/session-messages-page below.
function _parseRuntimeEvent(row) {
  return require('../../lib/runtime-events-read').parseRuntimeEvent(row);
}

function _isNativeCanonicalUpgradeCandidate(normalized) {
  const candidate = normalized.payload?.event;
  return normalized.type === _CANONICAL_UI_EVENT_TYPE
    && !!candidate?.id
    && candidate.fidelity === 'native';
}

// The canonical wrapper's OUTER type is still dropped by default (privacy + volume — most
// canonical UI events carry message text/tool args). The one allowlisted exception is an
// input.<status> event wrapped inside it, which is reduced below to a payload-free
// `{clientMessageId}` and stored under the INNER type name directly (see
// _appendRuntimeEventOnHandle) — there is no payload_json column on ctm_runtime_events to carry
// a nested `{event: {...}}` object through, so unwrapping at write time is the only way an
// input.confirmed status can round-trip at all.
function _canonicalInputStatusType(normalized) {
  if (normalized.type !== _CANONICAL_UI_EVENT_TYPE) return '';
  const inner = normalized.payload && normalized.payload.event;
  const innerType = String((inner && inner.type) || '').trim();
  return _INPUT_STATUS_EVENT_TYPE_RE.test(innerType) ? innerType : '';
}

function _minimizedInputStatusPayload(normalized) {
  const inner = (normalized.payload && normalized.payload.event) || {};
  const data = (inner && inner.data) || {};
  const clientMessageId = String(data.clientMessageId || '').trim().slice(0, 160);
  return { source: clientMessageId };
}

function _opaqueRuntimeIdentity(prefix, value) {
  return `${prefix}-v2:${crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 32)}`;
}

// Ctm_runtime_events has no payload column (payload_json was retired), so the boot
// integrity probe's verdict would be dropped by the default `{}` below and the row would record
// only "a check happened". Project the three facts worth keeping onto existing columns:
// provider=<domain>, fidelity='ok'|'failed', source=<previous exit's db_close>. No new column.
function _minimizedDbIntegrityPayload(payload) {
  return { provider: String(payload.domain || '').slice(0, 160), fidelity: payload.ok ? 'ok' : 'failed', source: String(payload.prevDbClose || 'unknown').slice(0, 160) };
}

// The phone's return receipt has no
// payload column either (payload_json was retired), so it rides `source` as compact JSON. The row
// is bounded BEFORE it arrives (lib/api/access.js: ≤8 KiB, ≤16 requests, ≤8 pill entries) and the
// type is only ever read by the receipt funnel (lib/runtime-events-read.js rebuilds it), so the
// whole sanitized receipt is the minimization — every field the funnel queries is allowed and no
// other one can ride along (the door's allow-list is the only producer).
function _minimizedPhoneReturnReceiptPayload(value) {
  const payload = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const clean = (candidate) => (candidate === null || candidate === undefined ? null : candidate);
  return {
    source: JSON.stringify({
      v: clean(payload.v), epoch: clean(payload.epoch), trigger: clean(payload.trigger),
      persisted: clean(payload.persisted), hiddenMs: clean(payload.hiddenMs), gatedBy: clean(payload.gatedBy),
      requests: clean(payload.requests) || [], appliedMs: clean(payload.appliedMs),
      timeToCurrentMs: clean(payload.timeToCurrentMs), pillTimeline: clean(payload.pillTimeline) || [],
      sessionsCount: clean(payload.sessionsCount),
    }),
  };
}

function _minimizedRuntimePayload(type, value) {
  if (type === 'db_integrity_check') return _minimizedDbIntegrityPayload(value && typeof value === 'object' ? value : {});
  if (type === 'phone-return-receipt') return _minimizedPhoneReturnReceiptPayload(value);
  if (!S._RUNTIME_CONTEXT_EVENT_TYPES.has(type)) return {};
  const payload = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const finite = (...values) => {
    const value = values.find((candidate) => candidate !== null && candidate !== '' && Number.isFinite(Number(candidate)));
    return value === undefined ? null : Number(value);
  };
  const bool = (...values) => {
    const value = values.find((candidate) => typeof candidate === 'boolean');
    return value === undefined ? null : value;
  };
  const clean = (...values) => {
    const value = values.find((candidate) => typeof candidate === 'string' && candidate.trim());
    return value === undefined ? '' : value.trim().slice(0, 160);
  };
  const result = {
    totalTokens: finite(payload.cumulativeTotal, payload.totalTokens, payload.total_tokens, payload.total),
    contextTokens: finite(payload.contextTokens, payload.context_tokens, payload.ctx),
    contextWindow: finite(payload.contextWindow, payload.context_window, payload.ctxWindow, payload.window),
    contextPct: finite(payload.ctxPct, payload.ctx_pct),
    pctLeftNative: finite(payload.pctLeftNative, payload.pct_left_native),
    postTokens: finite(payload.postTokens, payload.post_tokens),
    costUsd: finite(payload.costUsd, payload.cost_usd),
    autoCompact: bool(payload.autoCompact, payload.auto_compact),
    exact: bool(payload.exact),
    suppressPct: bool(payload.suppressPct, payload.suppress_pct),
    compacted: bool(payload.compacted),
    provider: clean(payload.provider),
    model: clean(payload.model, payload.model_id),
    fidelity: clean(payload.fidelity),
    source: clean(payload.source),
  };
  const boundary = payload.compact_boundary_id || payload.compactBoundaryId;
  if (boundary) result.compact_boundary_id = _opaqueRuntimeIdentity('boundary', boundary);
  return result;
}

function _appendRuntimeEventOnHandle(handle, event = {}) {
  const normalized = S.normalizeRuntimeEvent(event);
  if (!normalized.ctmSessionId || !normalized.type) return null;
  // Allowlisted BEFORE the drop-pattern check — otherwise 'canonical_ui_event' (which the
  // pattern matches on purpose, see above) drops the input.confirmed wrapper before we ever get
  // a chance to unwrap and store it.
  const inputStatusType = S._CTM_CONV_TAIL_TRUTH ? _canonicalInputStatusType(normalized) : '';
  if (!inputStatusType && _RUNTIME_EVENT_DROP_PATTERN.test(normalized.type)) return null;
  const effectiveType = inputStatusType || normalized.type;
  const minimizedPayload = inputStatusType
    ? _minimizedInputStatusPayload(normalized)
    : _minimizedRuntimePayload(normalized.type, normalized.payload);
  const eventId = _opaqueRuntimeIdentity('event', normalized.eventId);
  const idempotencyKey = _opaqueRuntimeIdentity('idem', normalized.idempotencyKey);
  handle.prepare(`
    INSERT OR IGNORE INTO ctm_runtime_events (
      event_id, idempotency_key, ctm_session_id, agent_session_id, turn_id,
      adapter, event_type, total_tokens, context_tokens, context_window, context_pct,
      pct_left_native, post_tokens, cost_usd, auto_compact, exact, suppress_pct,
      compacted, provider, model, fidelity, source, compact_boundary_id, created_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    eventId,
    idempotencyKey,
    normalized.ctmSessionId,
    normalized.agentSessionId,
    normalized.turnId,
    normalized.adapter,
    effectiveType,
    minimizedPayload.totalTokens,
    minimizedPayload.contextTokens,
    minimizedPayload.contextWindow,
    minimizedPayload.contextPct,
    minimizedPayload.pctLeftNative,
    minimizedPayload.postTokens,
    minimizedPayload.costUsd,
    minimizedPayload.autoCompact == null ? null : Number(minimizedPayload.autoCompact),
    minimizedPayload.exact == null ? null : Number(minimizedPayload.exact),
    minimizedPayload.suppressPct == null ? null : Number(minimizedPayload.suppressPct),
    minimizedPayload.compacted == null ? null : Number(minimizedPayload.compacted),
    minimizedPayload.provider,
    minimizedPayload.model,
    minimizedPayload.fidelity,
    minimizedPayload.source,
    minimizedPayload.compact_boundary_id || '',
    normalized.createdAtMs
  );
  return _parseRuntimeEvent(handle.prepare(`
    SELECT * FROM ctm_runtime_events
     WHERE idempotency_key = ?
     ORDER BY id ASC
     LIMIT 1
  `).get(idempotencyKey));
}

function appendRuntimeEvent(event = {}) {
  return _appendRuntimeEventOnHandle(writeLock.getDomainDb('telemetry'), event);
}

function appendRuntimeEventsBatch(events = []) {
  const bounded = Array.isArray(events) ? events.slice(0, 100) : [];
  if (bounded.length === 0) return [];
  // ctm_runtime_events is TELEMETRY — flip-aware handle, same as the singular
  // appendRuntimeEvent() just above. This batch sink was missed when that one was
  // fixed: a raw getDb() here throws `no such table: ctm_runtime_events` once the
  // domain has flipped.
  const handle = writeLock.getDomainDb('telemetry');
  const transaction = handle.transaction((rows) => rows.map(event => _appendRuntimeEventOnHandle(handle, event)));
  return typeof transaction.immediate === 'function' ? transaction.immediate(bounded) : transaction(bounded);
}

// apiSessionMessages polls this on EVERY Conversation tick — a `SELECT * ... LIMIT 5000` (~4,150
// rows/session and growing every turn) + per-row JSON.parse, measured 26-105ms on the main thread
// (apiSessionMessages ops of 1.8-3.5s in the live CPU profile). Delegates to lib/runtime-events-read
// so the SAME query + parse runs here (live connection, fallback) AND on the read-pool worker
// (off-thread, read-only connection, readRuntimeThreadHistory op) — parity by construction, same
// idiom as getSessionMessagesPage's delegation to lib/session-messages-page below.
function listRuntimeEvents(ctmSessionId, opts = {}) {
  return require('../../lib/runtime-events-read').listRuntimeEvents(writeLock.getDomainDb('telemetry'), ctmSessionId, opts);
}

// Cheap existence probe for apiSessionMessages: an indexed single-row seek (idx_ctm_runtime_events_
// session) so sessions with NO runtime events at all skip the read-pool round-trip entirely instead
// of paying a worker dispatch just to learn the answer is "nothing to read" — see the
// readRuntimeThreadHistory call site in server.js apiSessionMessages.
function hasRuntimeEvents(ctmSessionId) {
  const cleanSessionId = String(ctmSessionId || '').trim();
  if (!cleanSessionId || !writeLock._tableExists('ctm_runtime_events')) return false;
  return !!writeLock.getDomainDb('telemetry').prepare('SELECT 1 FROM ctm_runtime_events WHERE ctm_session_id = ? LIMIT 1').get(cleanSessionId);
}

// Latest event whose event_type is one of `eventTypes` for a session — the highest id wins.
// Backs latestContextTruth, which previously fetched + JSON-parsed the oldest 1000 events per
// session per poll just to find the latest token_usage + latest compact (a 3.98s/4min on-main cost
// in the live CPU profile, and wrong once a session exceeds 1000 events). One indexed DESC LIMIT 1
// seek per type (idx_ctm_runtime_events_session_type) → O(1), parses at most one row per type.
function latestRuntimeEventOfTypes(ctmSessionId, eventTypes, { turnId = '' } = {}) {
  const cleanSessionId = String(ctmSessionId || '').trim();
  if (!cleanSessionId || !Array.isArray(eventTypes) || eventTypes.length === 0) return null;
  const cleanTurnId = String(turnId || '').trim();
  const d = writeLock.getDomainDb('telemetry');
  let best = null;
  for (const t of eventTypes) {
    const et = String(t || '').trim();
    if (!et) continue;
    const row = cleanTurnId
      ? d.prepare(
          'SELECT * FROM ctm_runtime_events WHERE ctm_session_id = ? AND turn_id = ? AND event_type = ? ORDER BY id DESC LIMIT 1'
        ).get(cleanSessionId, cleanTurnId, et)
      : d.prepare(
          'SELECT * FROM ctm_runtime_events WHERE ctm_session_id = ? AND event_type = ? ORDER BY id DESC LIMIT 1'
        ).get(cleanSessionId, et);
    if (row && (!best || Number(row.id) > Number(best.id))) best = row;
  }
  return best ? _parseRuntimeEvent(best) : null;
}

function _runtimeUsageTimeMs(value, fallback = 0) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value));
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  const asNumber = Number(raw);
  if (Number.isFinite(asNumber)) return Math.max(0, Math.round(asNumber));
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function _runtimeUsageIso(ms) {
  const n = Number(ms || 0);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}

function _runtimeUsageNumber(...values) {
  for (const value of values) {
    if (value == null || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n)) return Math.max(0, Math.round(n));
  }
  return 0;
}

function _runtimeUsageSnapshot(row) {
  const event = _parseRuntimeEvent(row);
  if (!event || !event.ctmSessionId) return null;
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
  const createdAtMs = _runtimeUsageTimeMs(
    event.createdAtMs || payload.created_at_ms || payload.createdAtMs || event.created_at,
    0
  );
  const adapter = String(event.adapter || payload.adapter || payload.provider || 'unknown').trim().toLowerCase() || 'unknown';
  const provider = String(payload.provider || adapter || 'unknown').trim().toLowerCase() || 'unknown';
  const model = String(payload.model || payload.model_id || '').trim();
  const contextWindow = _runtimeUsageNumber(payload.ctxWindow, payload.context_window, payload.contextWindow, payload.window);
  const contextTokens = _runtimeUsageNumber(payload.ctx, payload.context_tokens, payload.contextTokens);
  return {
    id: Number(event.id || 0),
    ctm_session_id: event.ctmSessionId,
    agent_session_id: event.agentSessionId || '',
    adapter,
    provider,
    model,
    source: String(payload.source || event.type || 'runtime-token-usage').trim(),
    exact: payload.exact !== false,
    total_tokens: _runtimeUsageNumber(payload.cumulativeTotal, payload.cumulative_total, payload.total, payload.total_tokens, payload.totalTokens),
    context_tokens: contextTokens,
    context_window: contextWindow,
    ctx_pct: contextWindow > 0 ? Math.max(0, Math.min(100, Math.round((contextTokens / contextWindow) * 100))) : 0,
    compacted: !!payload.compacted,
    created_at_ms: createdAtMs,
    created_at: _runtimeUsageIso(createdAtMs) || event.created_at || '',
  };
}

function _runtimeUsageEmptySummary({ since = '', until = '', limit = 50000, unavailable = false, error = '' } = {}) {
  return {
    schema_version: 1,
    scope: 'ctm_runtime_latest_session_snapshots',
    window_semantics: 'latest cumulative token snapshot per session/adapter observed in the selected window; observed_delta_tokens is a lower-bound from first to last snapshot inside the same window',
    since: since || null,
    until: until || null,
    generated_at: new Date().toISOString(),
    limit,
    unavailable: !!unavailable,
    error: error || '',
    totals: {
      sessions: 0,
      adapters: 0,
      models: 0,
      events: 0,
      truncated: false,
      latest_total_tokens: 0,
      latest_context_tokens: 0,
      observed_delta_tokens: 0,
      exact_sessions: 0,
      estimated_sessions: 0,
      first_seen_at: null,
      last_seen_at: null,
    },
    byAdapter: [],
    byModel: [],
    bySession: [],
  };
}

function summarizeRuntimeTokenUsage({ since = '', until = '', limit = 50000 } = {}) {
  const cap = Math.max(100, Math.min(Number(limit) || 50000, 100000));
  if (!writeLock._tableExists('ctm_runtime_events')) return _runtimeUsageEmptySummary({ since, until, limit: cap });
  const sinceMs = _runtimeUsageTimeMs(since, 0);
  const untilMs = _runtimeUsageTimeMs(until, 0);
  const clauses = ["event_type IN ('context_token_usage', 'token_usage')"];
  const args = [];
  if (sinceMs > 0) { clauses.push('created_at_ms >= ?'); args.push(sinceMs); }
  if (untilMs > 0) { clauses.push('created_at_ms <= ?'); args.push(untilMs); }
  args.push(cap + 1);
  // ctm_runtime_events is TELEMETRY — flip-aware handle, not the plain base getDb().
  const rows = writeLock.dbFor('ctm_runtime_events').prepare(`
    SELECT id, event_id, idempotency_key, ctm_session_id, agent_session_id, turn_id,
           adapter, event_type, total_tokens, context_tokens, context_window, context_pct,
           pct_left_native, post_tokens, cost_usd, auto_compact, exact, suppress_pct,
           compacted, provider, model, fidelity, source, compact_boundary_id,
           created_at_ms, created_at
      FROM ctm_runtime_events
     WHERE ${clauses.join(' AND ')}
     ORDER BY id ASC
     LIMIT ?
  `).all(...args);
  const truncated = rows.length > cap;
  if (truncated) rows.length = cap;
  if (!rows.length) return _runtimeUsageEmptySummary({ since, until, limit: cap });

  const groups = new Map();
  for (const row of rows) {
    const snap = _runtimeUsageSnapshot(row);
    if (!snap) continue;
    const key = [snap.ctm_session_id, snap.agent_session_id, snap.adapter].join('\u0000');
    let group = groups.get(key);
    if (!group) {
      group = { first: snap, last: snap, events: 0 };
      groups.set(key, group);
    }
    group.events += 1;
    if (snap.id < group.first.id) group.first = snap;
    if (snap.id >= group.last.id) group.last = snap;
  }

  const totals = _runtimeUsageEmptySummary({ since, until, limit: cap }).totals;
  totals.truncated = truncated;
  const byAdapter = new Map();
  const byModel = new Map();
  const bySession = [];
  const addAggregate = (map, key, base, latest, delta, events) => {
    let acc = map.get(key);
    if (!acc) {
      acc = Object.assign({
        sessions: 0,
        events: 0,
        latest_total_tokens: 0,
        latest_context_tokens: 0,
        observed_delta_tokens: 0,
        exact_sessions: 0,
        estimated_sessions: 0,
        top_latest_total_tokens: 0,
        first_seen_at: null,
        last_seen_at: null,
      }, base);
      map.set(key, acc);
    }
    acc.sessions += 1;
    acc.events += events;
    acc.latest_total_tokens += latest.total_tokens;
    acc.latest_context_tokens += latest.context_tokens;
    acc.observed_delta_tokens += delta;
    if (latest.exact) acc.exact_sessions += 1;
    else acc.estimated_sessions += 1;
    if (Number(latest.total_tokens || 0) >= Number(acc.top_latest_total_tokens || 0)) {
      acc.provider = latest.provider || acc.provider;
      acc.model = latest.model || acc.model || '';
      acc.top_latest_total_tokens = Number(latest.total_tokens || 0);
    }
    if (latest.created_at && (!acc.first_seen_at || latest.created_at < acc.first_seen_at)) acc.first_seen_at = latest.created_at;
    if (latest.created_at && (!acc.last_seen_at || latest.created_at > acc.last_seen_at)) acc.last_seen_at = latest.created_at;
  };

  for (const group of groups.values()) {
    const first = group.first;
    const latest = group.last;
    const delta = Math.max(0, Number(latest.total_tokens || 0) - Number(first.total_tokens || 0));
    totals.sessions += 1;
    totals.events += group.events;
    totals.latest_total_tokens += latest.total_tokens;
    totals.latest_context_tokens += latest.context_tokens;
    totals.observed_delta_tokens += delta;
    if (latest.exact) totals.exact_sessions += 1;
    else totals.estimated_sessions += 1;
    if (latest.created_at && (!totals.first_seen_at || latest.created_at < totals.first_seen_at)) totals.first_seen_at = latest.created_at;
    if (latest.created_at && (!totals.last_seen_at || latest.created_at > totals.last_seen_at)) totals.last_seen_at = latest.created_at;
    addAggregate(byAdapter, latest.adapter, { adapter: latest.adapter, provider: latest.provider }, latest, delta, group.events);
    const modelKey = [latest.adapter, latest.provider, latest.model || 'unknown'].join('\u0000');
    addAggregate(byModel, modelKey, {
      adapter: latest.adapter,
      provider: latest.provider,
      model: latest.model || '',
    }, latest, delta, group.events);
    bySession.push({
      ctm_session_id: latest.ctm_session_id,
      agent_session_id: latest.agent_session_id,
      adapter: latest.adapter,
      provider: latest.provider,
      model: latest.model,
      source: latest.source,
      exact: latest.exact,
      total_tokens: latest.total_tokens,
      context_tokens: latest.context_tokens,
      context_window: latest.context_window,
      ctx_pct: latest.ctx_pct,
      observed_delta_tokens: delta,
      event_count: group.events,
      first_seen_at: first.created_at || null,
      last_seen_at: latest.created_at || null,
    });
  }
  totals.adapters = byAdapter.size;
  totals.models = byModel.size;
  const sortUsage = (a, b) => Number(b.latest_total_tokens || b.total_tokens || 0) - Number(a.latest_total_tokens || a.total_tokens || 0);
  return {
    schema_version: 1,
    scope: 'ctm_runtime_latest_session_snapshots',
    window_semantics: 'latest cumulative token snapshot per session/adapter observed in the selected window; observed_delta_tokens is a lower-bound from first to last snapshot inside the same window',
    since: since || null,
    until: until || null,
    generated_at: new Date().toISOString(),
    limit: cap,
    unavailable: false,
    error: '',
    totals,
    byAdapter: Array.from(byAdapter.values()).sort(sortUsage),
    byModel: Array.from(byModel.values()).sort(sortUsage).slice(0, 25),
    bySession: bySession.sort(sortUsage).slice(0, 25),
  };
}

function _parseRuntimeTurn(row) {
  if (!row) return null;
  return {
    ctmSessionId: row.ctm_session_id,
    ctm_session_id: row.ctm_session_id,
    turnId: row.turn_id,
    turn_id: row.turn_id,
    agentSessionId: row.agent_session_id || '',
    agent_session_id: row.agent_session_id || '',
    parentTurnId: row.parent_turn_id || '',
    parent_turn_id: row.parent_turn_id || '',
    userInputEventId: row.user_input_event_id || '',
    user_input_event_id: row.user_input_event_id || '',
    status: row.status || 'open',
    openedAtMs: Number(row.opened_at_ms || 0),
    opened_at_ms: Number(row.opened_at_ms || 0),
    closedAtMs: Number(row.closed_at_ms || 0),
    closed_at_ms: Number(row.closed_at_ms || 0),
    modelRoute: {},
    model_route_json: '{}',
    compactBoundary: {},
    compact_boundary_json: '{}',
    metadata: {},
    metadata_json: '{}',
    updatedAtMs: Number(row.updated_at_ms || 0),
    updated_at_ms: Number(row.updated_at_ms || 0),
  };
}

function getRuntimeTurn(ctmSessionId, turnId) {
  const row = writeLock.getDomainDb('core').prepare('SELECT * FROM ctm_runtime_turns WHERE ctm_session_id = ? AND turn_id = ?')
    .get(String(ctmSessionId || '').trim(), String(turnId || '').trim());
  return _parseRuntimeTurn(row);
}

function upsertRuntimeTurn(turn = {}) {
  const normalized = S.normalizeTurnRecord(turn);
  if (!normalized.ctmSessionId || !normalized.turnId) return null;
  const now = Date.now();
  writeLock.getDomainDb('core').prepare(`
    INSERT INTO ctm_runtime_turns (
      ctm_session_id, turn_id, agent_session_id, parent_turn_id, user_input_event_id,
      status, opened_at_ms, closed_at_ms, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ctm_session_id, turn_id) DO UPDATE SET
      agent_session_id = excluded.agent_session_id,
      parent_turn_id = excluded.parent_turn_id,
      user_input_event_id = excluded.user_input_event_id,
      status = excluded.status,
      opened_at_ms = MIN(ctm_runtime_turns.opened_at_ms, excluded.opened_at_ms),
      closed_at_ms = excluded.closed_at_ms,
      updated_at_ms = excluded.updated_at_ms
    WHERE ctm_runtime_turns.agent_session_id IS NOT excluded.agent_session_id
       OR ctm_runtime_turns.parent_turn_id IS NOT excluded.parent_turn_id
       OR ctm_runtime_turns.user_input_event_id IS NOT excluded.user_input_event_id
       OR ctm_runtime_turns.status IS NOT excluded.status
       OR ctm_runtime_turns.opened_at_ms IS NOT MIN(ctm_runtime_turns.opened_at_ms, excluded.opened_at_ms)
       OR ctm_runtime_turns.closed_at_ms IS NOT excluded.closed_at_ms
  `).run(
    normalized.ctmSessionId,
    normalized.turnId,
    normalized.agentSessionId,
    normalized.parentTurnId,
    normalized.userInputEventId,
    normalized.status,
    normalized.openedAtMs,
    normalized.closedAtMs,
    now
  );
  return getRuntimeTurn(normalized.ctmSessionId, normalized.turnId);
}

function listRuntimeTurns(ctmSessionId, { status = '', limit = 200 } = {}) {
  const cleanSessionId = String(ctmSessionId || '').trim();
  if (!cleanSessionId) return [];
  const cap = Math.max(1, Math.min(Number(limit) || 200, 1000));
  const cleanStatus = String(status || '').trim();
  const rows = cleanStatus
    ? writeLock.getDomainDb('core').prepare('SELECT * FROM ctm_runtime_turns WHERE ctm_session_id = ? AND status = ? ORDER BY opened_at_ms ASC LIMIT ?').all(cleanSessionId, cleanStatus, cap)
    : writeLock.getDomainDb('core').prepare('SELECT * FROM ctm_runtime_turns WHERE ctm_session_id = ? ORDER BY opened_at_ms ASC LIMIT ?').all(cleanSessionId, cap);
  return rows.map(_parseRuntimeTurn).filter(Boolean);
}

function _parseRuntimeInputEnvelope(row) {
  if (!row) return null;
  return {
    inputId: row.input_id,
    input_id: row.input_id,
    ctmSessionId: row.ctm_session_id,
    ctm_session_id: row.ctm_session_id,
    agentSessionId: row.agent_session_id || '',
    agent_session_id: row.agent_session_id || '',
    mode: row.mode || 'mailbox',
    source: row.source || 'runtime',
    text: '',
    attachments: [],
    attachments_json: '[]',
    createdAtMs: Number(row.created_at_ms || 0),
    created_at_ms: Number(row.created_at_ms || 0),
    acceptedAtMs: Number(row.accepted_at_ms || 0),
    accepted_at_ms: Number(row.accepted_at_ms || 0),
    deliveredAtMs: Number(row.delivered_at_ms || 0),
    delivered_at_ms: Number(row.delivered_at_ms || 0),
    result: row.result || 'pending',
    resultReason: '',
    result_reason: '',
    metadata: {},
    metadata_json: '{}',
    updatedAtMs: Number(row.updated_at_ms || 0),
    updated_at_ms: Number(row.updated_at_ms || 0),
  };
}

function insertRuntimeInputEnvelopeIfAbsent(input = {}) {
  const normalized = S.normalizeInputEnvelope(input);
  if (!normalized.ctmSessionId || !normalized.inputId) return null;
  const now = Date.now();
  const result = writeLock.getDomainDb('core').prepare(`
    INSERT OR IGNORE INTO ctm_runtime_input_envelopes (
      input_id, ctm_session_id, agent_session_id, mode, source, created_at_ms,
      accepted_at_ms, delivered_at_ms, result, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    normalized.inputId,
    normalized.ctmSessionId,
    normalized.agentSessionId,
    normalized.mode,
    normalized.source,
    normalized.createdAtMs,
    normalized.acceptedAtMs,
    normalized.deliveredAtMs,
    normalized.result,
    now
  );
  return {
    inserted: Number(result.changes || 0) === 1,
    envelope: _parseRuntimeInputEnvelope(writeLock.getDomainDb('core').prepare('SELECT * FROM ctm_runtime_input_envelopes WHERE input_id = ?').get(normalized.inputId)),
  };
}

function upsertRuntimeInputEnvelope(input = {}) {
  const normalized = S.normalizeInputEnvelope(input);
  if (!normalized.ctmSessionId || !normalized.inputId) return null;
  const now = Date.now();
  writeLock.getDomainDb('core').prepare(`
    INSERT INTO ctm_runtime_input_envelopes (
      input_id, ctm_session_id, agent_session_id, mode, source, created_at_ms,
      accepted_at_ms, delivered_at_ms, result, updated_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(input_id) DO UPDATE SET
      ctm_session_id = excluded.ctm_session_id,
      agent_session_id = excluded.agent_session_id,
      mode = excluded.mode,
      source = excluded.source,
      created_at_ms = MIN(ctm_runtime_input_envelopes.created_at_ms, excluded.created_at_ms),
      accepted_at_ms = excluded.accepted_at_ms,
      delivered_at_ms = excluded.delivered_at_ms,
      result = CASE
        -- Terminal: 'confirmed'/'rejected'/'cancelled' never move once reached.
        WHEN ctm_runtime_input_envelopes.result IN ('confirmed', 'rejected', 'cancelled')
          THEN ctm_runtime_input_envelopes.result
        -- 'delivered' is terminal EXCEPT for the forward delivered->confirmed
        -- transition:
        -- the provider-echo confirmation always arrives after delivery, so it
        -- must be allowed to advance past 'delivered' instead of being swallowed
        -- by the old "delivered is sticky" rule.
        WHEN ctm_runtime_input_envelopes.result = 'delivered' AND excluded.result = 'confirmed'
          THEN excluded.result
        WHEN ctm_runtime_input_envelopes.result = 'delivered'
          THEN ctm_runtime_input_envelopes.result
        ELSE excluded.result
      END,
      updated_at_ms = excluded.updated_at_ms
    WHERE ctm_runtime_input_envelopes.ctm_session_id IS NOT excluded.ctm_session_id
       OR ctm_runtime_input_envelopes.agent_session_id IS NOT excluded.agent_session_id
       OR ctm_runtime_input_envelopes.mode IS NOT excluded.mode
       OR ctm_runtime_input_envelopes.source IS NOT excluded.source
       OR ctm_runtime_input_envelopes.created_at_ms IS NOT MIN(ctm_runtime_input_envelopes.created_at_ms, excluded.created_at_ms)
       OR ctm_runtime_input_envelopes.accepted_at_ms IS NOT excluded.accepted_at_ms
       OR ctm_runtime_input_envelopes.delivered_at_ms IS NOT excluded.delivered_at_ms
       OR (
         ctm_runtime_input_envelopes.result NOT IN ('confirmed', 'rejected', 'cancelled')
         AND ctm_runtime_input_envelopes.result IS NOT excluded.result
       )
  `).run(
    normalized.inputId,
    normalized.ctmSessionId,
    normalized.agentSessionId,
    normalized.mode,
    normalized.source,
    normalized.createdAtMs,
    normalized.acceptedAtMs,
    normalized.deliveredAtMs,
    normalized.result,
    now
  );
  return _parseRuntimeInputEnvelope(writeLock.getDomainDb('core').prepare('SELECT * FROM ctm_runtime_input_envelopes WHERE input_id = ?').get(normalized.inputId));
}

function updateRuntimeInputEnvelope(inputId, patch = {}) {
  const existing = _parseRuntimeInputEnvelope(writeLock.getDomainDb('core').prepare('SELECT * FROM ctm_runtime_input_envelopes WHERE input_id = ?').get(String(inputId || '').trim()));
  if (!existing) return null;
  return upsertRuntimeInputEnvelope({
    ...existing,
    ...patch,
    inputId: existing.inputId,
    ctmSessionId: patch.ctmSessionId || patch.ctm_session_id || existing.ctmSessionId,
  });
}

function getRuntimeInputEnvelope(inputId) {
  const cleanInputId = String(inputId || '').trim();
  if (!cleanInputId) return null;
  return _parseRuntimeInputEnvelope(writeLock.getDomainDb('core').prepare('SELECT * FROM ctm_runtime_input_envelopes WHERE input_id = ?').get(cleanInputId));
}

function listRuntimeInputEnvelopes(ctmSessionId, { result = '', limit = 200 } = {}) {
  const cleanSessionId = String(ctmSessionId || '').trim();
  if (!cleanSessionId) return [];
  const cap = Math.max(1, Math.min(Number(limit) || 200, 1000));
  const cleanResult = String(result || '').trim();
  const rows = cleanResult
    ? writeLock.getDomainDb('core').prepare('SELECT * FROM ctm_runtime_input_envelopes WHERE ctm_session_id = ? AND result = ? ORDER BY created_at_ms ASC LIMIT ?').all(cleanSessionId, cleanResult, cap)
    : writeLock.getDomainDb('core').prepare('SELECT * FROM ctm_runtime_input_envelopes WHERE ctm_session_id = ? ORDER BY created_at_ms ASC LIMIT ?').all(cleanSessionId, cap);
  return rows.map(_parseRuntimeInputEnvelope).filter(Boolean);
}

function _parseRuntimeRouteSnapshot(row) {
  if (!row) return null;
  return {
    routeId: row.route_id,
    route_id: row.route_id,
    ctmSessionId: row.ctm_session_id,
    ctm_session_id: row.ctm_session_id,
    agentSessionId: row.agent_session_id || '',
    agent_session_id: row.agent_session_id || '',
    turnId: row.turn_id || '',
    turn_id: row.turn_id || '',
    requestedModel: row.requested_model || '',
    requested_model: row.requested_model || '',
    resolvedModel: row.resolved_model || '',
    resolved_model: row.resolved_model || '',
    provider: row.provider || '',
    connectionLayer: row.connection_layer || 'unknown',
    connection_layer: row.connection_layer || 'unknown',
    routeSource: row.route_source || 'unknown',
    route_source: row.route_source || 'unknown',
    supportsImages: !!row.supports_images,
    supports_images: !!row.supports_images,
    supportsTools: !!row.supports_tools,
    supports_tools: !!row.supports_tools,
    supportsMcp: !!row.supports_mcp,
    supports_mcp: !!row.supports_mcp,
    createdAtMs: Number(row.created_at_ms || 0),
    created_at_ms: Number(row.created_at_ms || 0),
    metadata: {},
    metadata_json: '{}',
  };
}

function upsertRuntimeRouteSnapshot(snapshot = {}) {
  const normalized = S.normalizeRouteSnapshot(snapshot);
  if (!normalized.ctmSessionId || !normalized.routeId) return null;
  writeLock.getDomainDb('core').prepare(`
    INSERT INTO ctm_runtime_route_snapshots (
      route_id, ctm_session_id, agent_session_id, turn_id, requested_model,
      resolved_model, provider, connection_layer, route_source, supports_images,
      supports_tools, supports_mcp, created_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(route_id) DO UPDATE SET
      ctm_session_id = excluded.ctm_session_id,
      agent_session_id = excluded.agent_session_id,
      turn_id = excluded.turn_id,
      requested_model = excluded.requested_model,
      resolved_model = excluded.resolved_model,
      provider = excluded.provider,
      connection_layer = excluded.connection_layer,
      route_source = excluded.route_source,
      supports_images = excluded.supports_images,
      supports_tools = excluded.supports_tools,
      supports_mcp = excluded.supports_mcp,
      created_at_ms = excluded.created_at_ms
    WHERE ctm_runtime_route_snapshots.ctm_session_id IS NOT excluded.ctm_session_id
       OR ctm_runtime_route_snapshots.agent_session_id IS NOT excluded.agent_session_id
       OR ctm_runtime_route_snapshots.turn_id IS NOT excluded.turn_id
       OR ctm_runtime_route_snapshots.requested_model IS NOT excluded.requested_model
       OR ctm_runtime_route_snapshots.resolved_model IS NOT excluded.resolved_model
       OR ctm_runtime_route_snapshots.provider IS NOT excluded.provider
       OR ctm_runtime_route_snapshots.connection_layer IS NOT excluded.connection_layer
       OR ctm_runtime_route_snapshots.route_source IS NOT excluded.route_source
       OR ctm_runtime_route_snapshots.supports_images IS NOT excluded.supports_images
       OR ctm_runtime_route_snapshots.supports_tools IS NOT excluded.supports_tools
       OR ctm_runtime_route_snapshots.supports_mcp IS NOT excluded.supports_mcp
       OR ctm_runtime_route_snapshots.created_at_ms IS NOT excluded.created_at_ms
  `).run(
    normalized.routeId,
    normalized.ctmSessionId,
    normalized.agentSessionId,
    normalized.turnId,
    normalized.requestedModel,
    normalized.resolvedModel,
    normalized.provider,
    normalized.connectionLayer,
    normalized.routeSource,
    normalized.supportsImages ? 1 : 0,
    normalized.supportsTools ? 1 : 0,
    normalized.supportsMcp ? 1 : 0,
    normalized.createdAtMs
  );
  return _parseRuntimeRouteSnapshot(writeLock.getDomainDb('core').prepare('SELECT * FROM ctm_runtime_route_snapshots WHERE route_id = ?').get(normalized.routeId));
}

function getLatestRuntimeRouteSnapshot(ctmSessionId, { turnId = '' } = {}) {
  const cleanSessionId = String(ctmSessionId || '').trim();
  if (!cleanSessionId) return null;
  const cleanTurnId = String(turnId || '').trim();
  const row = cleanTurnId
    ? writeLock.getDomainDb('core').prepare('SELECT * FROM ctm_runtime_route_snapshots WHERE ctm_session_id = ? AND turn_id = ? ORDER BY created_at_ms DESC LIMIT 1').get(cleanSessionId, cleanTurnId)
    : writeLock.getDomainDb('core').prepare('SELECT * FROM ctm_runtime_route_snapshots WHERE ctm_session_id = ? ORDER BY created_at_ms DESC LIMIT 1').get(cleanSessionId);
  return _parseRuntimeRouteSnapshot(row);
}

function _parseRuntimeApproval(row) {
  if (!row) return null;
  return {
    approvalId: row.approval_id,
    approval_id: row.approval_id,
    ctmSessionId: row.ctm_session_id,
    ctm_session_id: row.ctm_session_id,
    agentSessionId: row.agent_session_id || '',
    agent_session_id: row.agent_session_id || '',
    turnId: row.turn_id || '',
    turn_id: row.turn_id || '',
    sourceEventId: '',
    source_event_id: '',
    status: row.status || 'pending',
    prompt: '',
    toolName: '',
    tool_name: '',
    decision: '',
    decidedBy: '',
    decided_by: '',
    requestedAtMs: Number(row.requested_at_ms || 0),
    requested_at_ms: Number(row.requested_at_ms || 0),
    resolvedAtMs: Number(row.resolved_at_ms || 0),
    resolved_at_ms: Number(row.resolved_at_ms || 0),
    ...S.runtimeApprovalV2.parseRow(row),
    metadata: {},
    metadata_json: '{}',
    updatedAtMs: Number(row.updated_at_ms || 0),
    updated_at_ms: Number(row.updated_at_ms || 0),
  };
}

function upsertRuntimeApproval(approval = {}) {
  const normalized = S.normalizeApprovalRecord(approval);
  if (!normalized.ctmSessionId || !normalized.approvalId) return null;
  const database = writeLock.getDomainDb('core');
  database.prepare(S.runtimeApprovalV2.UPSERT_SQL).run(
    ...S.runtimeApprovalV2.upsertArgs(normalized, Date.now()),
  );
  return _parseRuntimeApproval(database.prepare(
    'SELECT * FROM ctm_runtime_approvals WHERE approval_id = ?',
  ).get(normalized.approvalId));
}

// The ledger, not the in-memory broker, is the authority
// on whether an approvalId is already terminal. The broker evicts terminal
// episodes after episodeTtlMs (60s), so `broker.get(baseEpisodeKey)` answers
// null for a prompt whose row is terminal-and-immutable in the DB — and the
// scheduler then reused the SAME approvalId, whose write the store's own
// immutability guard silently dropped. A read-only, synchronous phase
// probe (the same domain DB every other read here uses) lets the scheduler
// suffix the recurrence key instead.
function isRuntimeApprovalTerminal(approvalId) {
  const id = String(approvalId || '').trim();
  if (!id) return false;
  const row = writeLock.getDomainDb('core').prepare(
    'SELECT phase FROM ctm_runtime_approvals WHERE approval_id = ?',
  ).get(id);
  return !!row && row.phase === 'terminal';
}

function resolveRuntimeApproval(approvalId, {
  decision = '', decidedBy = '', status = 'approved', metadata = {}, ctmSessionId = '', resolvedAtMs = 0,
} = {}) {
  const cleanApprovalId = String(approvalId || '').trim();
  const cleanSessionId = String(ctmSessionId || '').trim();
  if (!cleanApprovalId) return null;
  const existing = _parseRuntimeApproval(writeLock.getDomainDb('core').prepare('SELECT * FROM ctm_runtime_approvals WHERE approval_id = ?').get(String(approvalId || '').trim()));
  if (!existing || existing.status !== 'pending' || (cleanSessionId && existing.ctmSessionId !== cleanSessionId)) return null;
  const resolvedAt = Number(resolvedAtMs || 0) || Date.now();
  const outcome = S.runtimeApprovalV2.terminalOutcome(status);
  const policyDecision = decision === 'allow' ? 'allow'
    : decision === 'deny' ? 'deny'
      : existing.policyDecision;
  const result = cleanSessionId
    ? writeLock.getDomainDb('core').prepare(`
        UPDATE ctm_runtime_approvals
           SET status = ?, phase = 'terminal', outcome = ?, policy_decision = ?,
               resolved_at_ms = ?, terminal_at_ms = ?, updated_at_ms = ?
         WHERE approval_id = ? AND ctm_session_id = ? AND status = 'pending'
      `).run(status, outcome, policyDecision, resolvedAt, resolvedAt, resolvedAt, cleanApprovalId, cleanSessionId)
    : writeLock.getDomainDb('core').prepare(`
        UPDATE ctm_runtime_approvals
           SET status = ?, phase = 'terminal', outcome = ?, policy_decision = ?,
               resolved_at_ms = ?, terminal_at_ms = ?, updated_at_ms = ?
         WHERE approval_id = ? AND status = 'pending'
      `).run(status, outcome, policyDecision, resolvedAt, resolvedAt, resolvedAt, cleanApprovalId);
  if (Number(result?.changes || 0) !== 1) return null;
  return {
    ...existing,
    status,
    decision,
    decidedBy,
    decided_by: decidedBy,
    resolvedAtMs: resolvedAt,
    phase: 'terminal',
    outcome,
    policyDecision,
    policy_decision: policyDecision,
    resolved_at_ms: resolvedAt,
    metadata: {},
    metadata_json: '{}',
    updatedAtMs: resolvedAt,
    terminalAtMs: resolvedAt,
    terminal_at_ms: resolvedAt,
    updated_at_ms: resolvedAt,
  };
}

function expirePendingShadowRuntimeApprovalsBefore(cutoffMs, resolvedAtMs = 0) {
  const cutoff = Math.max(0, Math.floor(Number(cutoffMs) || 0));
  const resolvedAt = Math.max(cutoff, Math.floor(Number(resolvedAtMs) || Date.now()));
  if (!cutoff) return { expired: 0, cutoffMs: 0, resolvedAtMs: resolvedAt };
  const result = writeLock.getDomainDb('core').prepare(`
    UPDATE ctm_runtime_approvals
       SET status = 'expired', phase = 'terminal', outcome = 'expired',
           resolved_at_ms = ?, terminal_at_ms = ?, updated_at_ms = ?
     WHERE status = 'pending'
       AND approval_id GLOB 'shadow:*'
       AND requested_at_ms < ?
  `).run(resolvedAt, resolvedAt, resolvedAt, cutoff);
  return {
    expired: Number(result?.changes || 0),
    cutoffMs: cutoff,
    resolvedAtMs: resolvedAt,
  };
}

function listRuntimeApprovals(ctmSessionId, { status = '', limit = 100 } = {}) {
  const cleanSessionId = String(ctmSessionId || '').trim();
  if (!cleanSessionId) return [];
  const cap = Math.max(1, Math.min(Number(limit) || 100, 500));
  const cleanStatus = String(status || '').trim();
  const rows = cleanStatus
    ? writeLock.getDomainDb('core').prepare('SELECT * FROM ctm_runtime_approvals WHERE ctm_session_id = ? AND status = ? ORDER BY requested_at_ms DESC LIMIT ?').all(cleanSessionId, cleanStatus, cap)
    : writeLock.getDomainDb('core').prepare('SELECT * FROM ctm_runtime_approvals WHERE ctm_session_id = ? ORDER BY requested_at_ms DESC LIMIT ?').all(cleanSessionId, cap);
  return rows.map(_parseRuntimeApproval).filter(Boolean);
}

function listPendingMemdaRuntimeApprovals({ limit = 500 } = {}) {
  const cap = Math.max(1, Math.min(Number(limit) || 500, 500));
  return writeLock.getDomainDb('core').prepare(`
    SELECT * FROM ctm_runtime_approvals
     WHERE status = 'pending' AND approval_id LIKE 'memda:%'
     ORDER BY requested_at_ms DESC LIMIT ?
  `).all(cap).map(_parseRuntimeApproval).filter(Boolean);
}

// The existing
// sweepers cover shadow:* (expirePendingShadowRuntimeApprovalsBefore) and memda:%
// (listPendingMemdaRuntimeApprovals, read by
// lib/memda-runtime-approval-reconcile.js) only — a `pty:` episode left non-terminal
// by a session or process generation that is gone had no sweeper at all. This is a
// plain read (like the memda:% list above): lib/runtime-approval-recorder.js's
// sweepStalePtyEpisodes terminalizes matching rows through the normal
// recordApprovalEpisodeEvent -> upsertRuntimeApproval seam, never a raw UPDATE here.
function listNonTerminalPtyRuntimeApprovals({ limit = 500 } = {}) {
  return S.queryNonTerminalPtyRuntimeApprovals(writeLock.getDomainDb('core'), { limit }).map(_parseRuntimeApproval).filter(Boolean);
}
exports._parseRuntimeEvent = _parseRuntimeEvent;
exports._isNativeCanonicalUpgradeCandidate = _isNativeCanonicalUpgradeCandidate;
exports._canonicalInputStatusType = _canonicalInputStatusType;
exports._minimizedInputStatusPayload = _minimizedInputStatusPayload;
exports._opaqueRuntimeIdentity = _opaqueRuntimeIdentity;
exports._minimizedDbIntegrityPayload = _minimizedDbIntegrityPayload;
exports._minimizedRuntimePayload = _minimizedRuntimePayload;
exports._appendRuntimeEventOnHandle = _appendRuntimeEventOnHandle;
exports.appendRuntimeEvent = appendRuntimeEvent;
exports.appendRuntimeEventsBatch = appendRuntimeEventsBatch;
exports.listRuntimeEvents = listRuntimeEvents;
exports.hasRuntimeEvents = hasRuntimeEvents;
exports.latestRuntimeEventOfTypes = latestRuntimeEventOfTypes;
exports._runtimeUsageTimeMs = _runtimeUsageTimeMs;
exports._runtimeUsageIso = _runtimeUsageIso;
exports._runtimeUsageNumber = _runtimeUsageNumber;
exports._runtimeUsageSnapshot = _runtimeUsageSnapshot;
exports._runtimeUsageEmptySummary = _runtimeUsageEmptySummary;
exports.summarizeRuntimeTokenUsage = summarizeRuntimeTokenUsage;
exports._parseRuntimeTurn = _parseRuntimeTurn;
exports.getRuntimeTurn = getRuntimeTurn;
exports.upsertRuntimeTurn = upsertRuntimeTurn;
exports.listRuntimeTurns = listRuntimeTurns;
exports._parseRuntimeInputEnvelope = _parseRuntimeInputEnvelope;
exports.insertRuntimeInputEnvelopeIfAbsent = insertRuntimeInputEnvelopeIfAbsent;
exports.upsertRuntimeInputEnvelope = upsertRuntimeInputEnvelope;
exports.updateRuntimeInputEnvelope = updateRuntimeInputEnvelope;
exports.getRuntimeInputEnvelope = getRuntimeInputEnvelope;
exports.listRuntimeInputEnvelopes = listRuntimeInputEnvelopes;
exports._parseRuntimeRouteSnapshot = _parseRuntimeRouteSnapshot;
exports.upsertRuntimeRouteSnapshot = upsertRuntimeRouteSnapshot;
exports.getLatestRuntimeRouteSnapshot = getLatestRuntimeRouteSnapshot;
exports._parseRuntimeApproval = _parseRuntimeApproval;
exports.upsertRuntimeApproval = upsertRuntimeApproval;
exports.isRuntimeApprovalTerminal = isRuntimeApprovalTerminal;
exports.resolveRuntimeApproval = resolveRuntimeApproval;
exports.expirePendingShadowRuntimeApprovalsBefore = expirePendingShadowRuntimeApprovalsBefore;
exports.listRuntimeApprovals = listRuntimeApprovals;
exports.listPendingMemdaRuntimeApprovals = listPendingMemdaRuntimeApprovals;
exports.listNonTerminalPtyRuntimeApprovals = listNonTerminalPtyRuntimeApprovals;
