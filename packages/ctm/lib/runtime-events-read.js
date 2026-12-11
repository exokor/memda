'use strict';

// Shared runtime-events reader, extracted from db.js so the SAME SELECT + row→event parse runs
// on the main thread (db.js listRuntimeEvents/_parseRuntimeEvent, kept as thin delegates below)
// AND on the read-pool worker (off-thread, read-only connection) that backs apiSessionMessages'
// live-turn history path — parity by construction, the same idiom as lib/session-messages-page.js's
// getMessagesArray/getMessagesPage split from db.js.
//
// apiSessionMessages polls this on EVERY Conversation tick via readRuntimeThreadHistory:
// `SELECT * FROM ctm_runtime_events WHERE ctm_session_id=? AND id>? LIMIT 5000` (many rows per
// session and growing every turn + a JSON.parse per row + buildThreadHistory, all previously on
// the main thread. Moving the read+parse off-thread frees that time; the SQL and
// parse below are byte-identical to the old inline db.js path, so the served history never changes.

function _parseJsonObject(value) {
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function _fixedMetricPayload(row) {
  const payload = {};
  const putNumber = (key, value) => {
    if (value !== null && value !== undefined && Number.isFinite(Number(value))) payload[key] = Number(value);
  };
  const putBoolean = (key, value) => {
    if (value !== null && value !== undefined) payload[key] = Number(value) !== 0;
  };
  const putText = (key, value) => {
    if (typeof value === 'string' && value) payload[key] = value;
  };
  putNumber('cumulativeTotal', row.total_tokens);
  putNumber('contextTokens', row.context_tokens);
  putNumber('contextWindow', row.context_window);
  putNumber('ctxPct', row.context_pct);
  putNumber('pctLeftNative', row.pct_left_native);
  putNumber('postTokens', row.post_tokens);
  putNumber('costUsd', row.cost_usd);
  putBoolean('autoCompact', row.auto_compact);
  putBoolean('exact', row.exact);
  putBoolean('suppressPct', row.suppress_pct);
  putBoolean('compacted', row.compacted);
  putText('provider', row.provider);
  putText('model', row.model);
  putText('fidelity', row.fidelity);
  putText('source', row.source);
  putText('compact_boundary_id', row.compact_boundary_id);
  return payload;
}

// A phone return receipt has no payload
// column to read back from, so its projection rides `source` as compact JSON (write side:
// db/parts/09-parse-runtime.js _minimizedPhoneReturnReceiptPayload — the door's own allow-list in
// lib/api/access.js is the minimization). Rebuild the object here so the receipt funnel reads the
// receipt it sent instead of an empty payload; a legacy/empty row still yields {}.
function _phoneReturnReceiptPayload(row) {
  return _parseJsonObject(row && row.source);
}

// --- Row → runtime event object (mirrors db.js _parseRuntimeEvent EXACTLY) ---
function parseRuntimeEvent(row) {
  if (!row) return null;
  const payload = Object.hasOwn(row, 'payload_json')
    ? _parseJsonObject(row.payload_json)
    : row.event_type === 'phone-return-receipt' ? _phoneReturnReceiptPayload(row) : _fixedMetricPayload(row);
  return {
    id: row.id,
    eventId: row.event_id,
    event_id: row.event_id,
    idempotencyKey: row.idempotency_key,
    idempotency_key: row.idempotency_key,
    ctmSessionId: row.ctm_session_id,
    ctm_session_id: row.ctm_session_id,
    agentSessionId: row.agent_session_id || '',
    agent_session_id: row.agent_session_id || '',
    turnId: row.turn_id || '',
    turn_id: row.turn_id || '',
    adapter: row.adapter || 'unknown',
    type: row.event_type || '',
    event_type: row.event_type || '',
    payload,
    payload_json: JSON.stringify(payload),
    createdAtMs: Number(row.created_at_ms || 0),
    created_at_ms: Number(row.created_at_ms || 0),
    created_at: row.created_at || '',
  };
}

// --- List events for a session (mirrors db.js listRuntimeEvents EXACTLY), O(limit) rows ---
// `d` is a better-sqlite3 handle (live main-thread connection OR the read-pool worker's
// read-only connection) — pure read, no side effects, so either can call it safely.
function listRuntimeEvents(d, ctmSessionId, { sinceId = 0, turnId = '', eventType = '', newestFirst = false, limit = 1000 } = {}) {
  const cleanSessionId = String(ctmSessionId || '').trim();
  if (!cleanSessionId) return [];
  const cleanEventType = String(eventType || '').trim();
  // Narrow typed projections (such as the Agent UI replay ledger) can safely
  // request a larger bounded window without raising the historical all-event
  // cap used by Conversation polling.
  const cap = Math.max(1, Math.min(Number(limit) || 1000, cleanEventType ? 10000 : 5000));
  const minId = Math.max(0, Number(sinceId || 0) || 0);
  const cleanTurnId = String(turnId || '').trim();
  const conditions = ['ctm_session_id = ?', 'id > ?'];
  const params = [cleanSessionId, minId];
  if (cleanTurnId) { conditions.push('turn_id = ?'); params.push(cleanTurnId); }
  if (cleanEventType) { conditions.push('event_type = ?'); params.push(cleanEventType); }
  params.push(cap);
  const rows = d.prepare(`
      SELECT id, event_id, idempotency_key, ctm_session_id, agent_session_id,
             turn_id, adapter, event_type, total_tokens, context_tokens, context_window,
             context_pct, pct_left_native, post_tokens, cost_usd, auto_compact, exact,
             suppress_pct, compacted, provider, model, fidelity, source,
             compact_boundary_id, created_at_ms, created_at
        FROM ctm_runtime_events
       WHERE ${conditions.join(' AND ')}
       ORDER BY id ${newestFirst ? 'DESC' : 'ASC'}
       LIMIT ?
    `).all(...params);
  return rows.map(parseRuntimeEvent).filter(Boolean);
}

module.exports = {
  parseRuntimeEvent,
  listRuntimeEvents,
};
