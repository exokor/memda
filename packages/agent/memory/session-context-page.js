'use strict';

const crypto = require('node:crypto');
const os = require('node:os');

const SESSION_PAGE_CURSOR_VERSION = 1;
const SESSION_PROJECTION_GENERATION = 2;
const DEFAULT_SESSION_PAGE_BYTES = 512 * 1024;
const HARD_SESSION_PAGE_BYTES = 3 * 1024 * 1024;
const DEFAULT_SESSION_TURN_LIMIT = 20;
const MAX_SESSION_TURN_LIMIT = 100;
const DEFAULT_SESSION_DEADLINE_MS = 750;
const MAX_SESSION_DEADLINE_MS = 5000;
const MAX_ROWS_PER_TURN_WINDOW = 128;
const MAX_SESSION_ROWS_PER_PAGE = 5000;
const MAX_CURSOR_BYTES = 4096;
const DIRECTIONS = new Set(['older', 'newer']);
const METRIC_SOURCE_ROWS = Symbol('sessionPageSourceRows');
const METRIC_REASONS = new Set([
  'invalid_cursor', 'cursor_stale', 'range_deadline_exceeded', 'range_db_busy',
  'range_query_failed', 'response_byte_budget_exceeded', 'session_id_required',
]);
let sessionPageMetrics = emptySessionPageMetrics();

function emptySessionPageMetrics() {
  return {
    requests: 0,
    successes: 0,
    source_rows: 0,
    returned_envelopes: 0,
    encoded_bytes: 0,
    oversized_envelopes: 0,
    total_latency_ms: 0,
    max_source_rows: 0,
    max_encoded_bytes: 0,
    max_latency_ms: 0,
    failures: {},
    truncations: {},
  };
}

function boundedMetricReason(value, fallback) {
  const reason = String(value || '').trim();
  return METRIC_REASONS.has(reason) ? reason : fallback;
}

function incrementReason(target, reason) {
  target[reason] = (target[reason] || 0) + 1;
}

function recordSessionPageMetric(result, latencyMs) {
  const rows = Math.max(0, Number(result?.[METRIC_SOURCE_ROWS]) || 0);
  const messages = Array.isArray(result?.messages) ? result.messages : [];
  const bytes = Math.max(0, Number(result?.encoded_bytes) || 0);
  const elapsed = Math.max(0, Math.trunc(Number(latencyMs) || 0));
  sessionPageMetrics.requests += 1;
  sessionPageMetrics.source_rows += rows;
  sessionPageMetrics.returned_envelopes += messages.length;
  sessionPageMetrics.encoded_bytes += bytes;
  sessionPageMetrics.oversized_envelopes += messages.filter((item) => item?.omitted === true).length;
  sessionPageMetrics.total_latency_ms += elapsed;
  sessionPageMetrics.max_source_rows = Math.max(sessionPageMetrics.max_source_rows, rows);
  sessionPageMetrics.max_encoded_bytes = Math.max(sessionPageMetrics.max_encoded_bytes, bytes);
  sessionPageMetrics.max_latency_ms = Math.max(sessionPageMetrics.max_latency_ms, elapsed);
  if (result?.ok === true) {
    sessionPageMetrics.successes += 1;
    if (result.truncated_reason) incrementReason(
      sessionPageMetrics.truncations,
      String(result.truncated_reason).slice(0, 48),
    );
  } else {
    incrementReason(sessionPageMetrics.failures, boundedMetricReason(result?.reason, 'other'));
  }
}

function getSessionPageMetrics() {
  return JSON.parse(JSON.stringify(sessionPageMetrics));
}

function resetSessionPageMetrics() {
  sessionPageMetrics = emptySessionPageMetrics();
}

function defaultCursorSecret(env = process.env) {
  const configured = String(env.CTM_SESSION_CURSOR_SECRET || '').trim();
  if (configured) return configured;
  return crypto.createHash('sha256')
    .update(`ctm-session-range-v1\0${env.HOME || os.homedir()}`)
    .digest();
}

function cursorPayload(input = {}) {
  const sessionId = String(input.sessionId || input.session_id || '').trim();
  const generation = Number(input.generation);
  const direction = String(input.direction || '').trim();
  const orderKey = String(input.orderKey || input.order_key || '').trim();
  const stableKey = String(input.stableKey || input.stable_key || '').trim();
  const skipTurnId = String(input.skipTurnId || input.skip_turn_id || '').trim();
  if (!sessionId
      || !Number.isSafeInteger(generation) || generation < 1
      || !DIRECTIONS.has(direction)
      || !orderKey || !stableKey) return null;
  return compact({
    v: SESSION_PAGE_CURSOR_VERSION,
    s: sessionId,
    g: generation,
    d: direction,
    o: orderKey,
    k: stableKey,
    x: skipTurnId,
  });
}

function cursorSecretBuffer(secret) {
  if (Buffer.isBuffer(secret)) return secret;
  return Buffer.from(String(secret || ''), 'utf8');
}

function signCursorBody(body, secret) {
  return crypto.createHmac('sha256', cursorSecretBuffer(secret)).update(body).digest('base64url');
}

function encodeSessionPageCursor(input, { secret = defaultCursorSecret() } = {}) {
  const payload = cursorPayload(input);
  if (!payload) return null;
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${signCursorBody(body, secret)}`;
}

function decodeSessionPageCursor(value, {
  secret = defaultCursorSecret(), sessionId, generation, direction,
} = {}) {
  const encoded = String(value || '').trim();
  if (!encoded || Buffer.byteLength(encoded, 'utf8') > MAX_CURSOR_BYTES) {
    return { ok: false, reason: 'invalid_cursor', field: 'token' };
  }
  const parts = encoded.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, reason: 'invalid_cursor', field: 'token' };
  }
  const expectedSignature = Buffer.from(signCursorBody(parts[0], secret), 'utf8');
  const actualSignature = Buffer.from(parts[1], 'utf8');
  if (actualSignature.length !== expectedSignature.length
      || !crypto.timingSafeEqual(actualSignature, expectedSignature)) {
    return { ok: false, reason: 'invalid_cursor', field: 'signature' };
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid_cursor', field: 'payload' };
  }
  if (!parsed || parsed.v !== SESSION_PAGE_CURSOR_VERSION) {
    return { ok: false, reason: 'invalid_cursor', field: 'version' };
  }
  const normalized = cursorPayload({
    sessionId: parsed.s,
    generation: parsed.g,
    direction: parsed.d,
    orderKey: parsed.o,
    stableKey: parsed.k,
    skipTurnId: parsed.x,
  });
  if (!normalized) return { ok: false, reason: 'invalid_cursor', field: 'payload' };
  const wantedGeneration = Number(generation);
  const bindings = [
    ['session_id', normalized.s, String(sessionId || '').trim()],
    ['generation', normalized.g, wantedGeneration],
    ['direction', normalized.d, String(direction || '').trim()],
  ];
  for (const [field, actual, expected] of bindings) {
    if (actual !== expected) {
      return {
        ok: false,
        reason: 'cursor_stale',
        field,
        current_generation: Number.isSafeInteger(wantedGeneration) ? wantedGeneration : SESSION_PROJECTION_GENERATION,
      };
    }
  }
  return {
    ok: true,
    cursor: {
      version: SESSION_PAGE_CURSOR_VERSION,
      sessionId: normalized.s,
      generation: normalized.g,
      direction: normalized.d,
      orderKey: normalized.o,
      stableKey: normalized.k,
      skipTurnId: normalized.x || '',
    },
  };
}

function clampInteger(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(parsed)));
}

function normalizeByteLimit(value) {
  return clampInteger(value, DEFAULT_SESSION_PAGE_BYTES, 1024, HARD_SESSION_PAGE_BYTES);
}

function normalizeTurnLimit(value) {
  if (value === 0 || value === '0' || value === 'all' || value === 'full') {
    return DEFAULT_SESSION_TURN_LIMIT;
  }
  return clampInteger(value, DEFAULT_SESSION_TURN_LIMIT, 1, MAX_SESSION_TURN_LIMIT);
}

function projectionDeadline(value, now = Date.now()) {
  return now + clampInteger(value, DEFAULT_SESSION_DEADLINE_MS, 1, MAX_SESSION_DEADLINE_MS);
}

function resolveSessionGeneration(db, sessionId) {
  try {
    const row = db.prepare(`
      SELECT generation FROM conversation_session_generation_v2
       WHERE session_id=? LIMIT 1
    `).get(sessionId);
    const generation = Number(row?.generation);
    return Number.isSafeInteger(generation) && generation >= SESSION_PROJECTION_GENERATION
      ? generation
      : SESSION_PROJECTION_GENERATION;
  } catch {
    return SESSION_PROJECTION_GENERATION;
  }
}

function deadlineFailure(sessionId, generation) {
  return {
    ok: false,
    source: 'ctm-db',
    session_id: sessionId,
    generation,
    reason: 'range_deadline_exceeded',
    retryable: true,
    messages: [],
  };
}

function staleGenerationFailure({ sessionId, generation, direction, cursorSecret }) {
  return {
    ok: false,
    reason: 'cursor_stale',
    field: 'generation',
    current_generation: generation,
    source: 'ctm-db',
    session_id: sessionId,
    generation,
    messages: [],
    recovery_cursor: encodeSessionPageCursor({
      sessionId,
      generation,
      direction,
      orderKey: direction === 'older' ? '\uffff' : '\u0001',
      stableKey: direction === 'older' ? '\uffff' : '\u0001',
    }, { secret: cursorSecret }),
    recovery_strategy: direction === 'older' ? 'restart_newest' : 'restart_oldest',
  };
}

function withMetricSourceRows(result, count) {
  Object.defineProperty(result, METRIC_SOURCE_ROWS, {
    value: Math.max(0, Number(count) || 0), enumerable: false,
  });
  return result;
}

function rowToEnvelope(row) {
  const rawBytes = Math.max(0, Number(row.text_bytes) || 0);
  const base = {
    source: 'ctm-db',
    source_table: 'conversation_text_items_v2',
    session_id: String(row.session_id || ''),
    conversation_id: String(row.session_id || ''),
    message_index: Number(row.message_index),
    stable_key: String(row.stable_key || ''),
    turn_id: String(row.turn_id || ''),
    order_key: String(row.position_key || ''),
    role: row.role,
    kind: row.kind,
    timestamp: Number(row.created_at_ms || 0) > 0
      ? new Date(Number(row.created_at_ms)).toISOString() : '',
    metadata: compact({ provider: row.provider, model: row.model }),
  };
  if (typeof row.text === 'string') return { ...base, content: row.text };
  return oversizedEnvelope(base, rawBytes);
}

function oversizedEnvelope(base, rawBytes) {
  return {
    ...base,
    omitted: true,
    omission_reason: 'envelope_exceeds_byte_budget',
    payload: {
      available: false,
      raw_bytes: rawBytes,
      details_available_from: 'canonical_provider_transcript',
      reason: 'not_persisted_in_ctm',
    },
  };
}

function compact(value) {
  const out = {};
  for (const [key, item] of Object.entries(value || {})) {
    if (item === undefined || item === null || item === '') continue;
    out[key] = item;
  }
  return out;
}

function groupContiguousTurns(rows) {
  const groups = [];
  for (const row of rows) {
    const turnId = String(row.turn_id || '');
    const latest = groups[groups.length - 1];
    if (!latest || latest.turnId !== turnId) groups.push({ turnId, rows: [row] });
    else latest.rows.push(row);
  }
  return groups;
}

function pageBytes(page) {
  let measured = 0;
  let previous = -1;
  while (measured !== previous) {
    previous = measured;
    page.encoded_bytes = measured;
    measured = Buffer.byteLength(JSON.stringify(page), 'utf8');
  }
  page.encoded_bytes = measured;
  return measured;
}

function coverageProof({ secret, sessionId, generation, direction, firstKey, lastKey, count }) {
  const body = JSON.stringify({ sessionId, generation, direction, firstKey, lastKey, count });
  return crypto.createHmac('sha256', cursorSecretBuffer(secret)).update(body).digest('base64url');
}

function messageQuery(direction, hasCursor, skipsTurn) {
  const comparator = direction === 'older' ? '<' : '>';
  const order = direction === 'older' ? 'DESC' : 'ASC';
  const cursorWhere = hasCursor
    ? `AND (p.position_key ${comparator} ? OR (p.position_key = ? AND p.stable_key ${comparator} ?))`
    : '';
  const skipWhere = skipsTurn ? 'AND i.turn_id <> ?' : '';
  return `
    SELECT i.item_id AS message_index,
           i.session_id,
           CASE WHEN i.kind='user_prompt' THEN 'user' ELSE 'assistant' END AS role,
           i.kind,
           CASE WHEN length(CAST(i.text AS BLOB)) <= ? THEN i.text ELSE NULL END AS text,
           length(CAST(i.text AS BLOB)) AS text_bytes,
           i.turn_id,i.stable_key,i.provider,i.model,i.created_at_ms,p.position_key
      FROM conversation_item_placement_v2 p
      JOIN conversation_text_items_v2 i
        ON i.session_id=p.session_id AND i.stable_key=p.stable_key
     WHERE p.session_id=? AND p.visible=1
       ${cursorWhere}
       ${skipWhere}
     ORDER BY p.position_key ${order}, p.stable_key ${order}
     LIMIT ?
  `;
}

function readSessionEnvelopePage(db, options = {}) {
  const startedAt = Date.now();
  let result;
  try {
    result = readSessionEnvelopePageInternal(db, options);
  } catch (err) {
    recordSessionPageMetric({ ok: false, reason: 'range_query_failed' }, Date.now() - startedAt);
    throw err;
  }
  recordSessionPageMetric(result, Date.now() - startedAt);
  return result;
}

function readSessionEnvelopePageInternal(db, options = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('db is required');
  const sessionId = String(options.session_id || options.sessionId || '').trim();
  if (!sessionId) {
    return { ok: false, source: 'ctm-db', reason: 'session_id_required', messages: [] };
  }
  const generation = Number.isSafeInteger(Number(options.generation))
    ? Number(options.generation) : resolveSessionGeneration(db, sessionId);
  const direction = DIRECTIONS.has(String(options.direction || 'older'))
    ? String(options.direction || 'older') : 'older';
  const byteLimit = normalizeByteLimit(options.byte_limit ?? options.byteLimit);
  const turnLimit = normalizeTurnLimit(options.turn_limit ?? options.turnLimit ?? options.limit);
  const cursorSecret = options.cursor_secret || options.cursorSecret || defaultCursorSecret(options.env);
  const expiresAt = projectionDeadline(options.deadline_ms ?? options.deadlineMs, options.now_ms ?? Date.now());
  const now = typeof options.now === 'function' ? options.now : Date.now;
  if (now() >= expiresAt) return deadlineFailure(sessionId, generation);

  let decodedCursor = null;
  if (options.cursor) {
    const decoded = decodeSessionPageCursor(options.cursor, {
      secret: cursorSecret, sessionId, generation, direction,
    });
    if (!decoded.ok) {
      const failure = {
        ...decoded,
        source: 'ctm-db',
        session_id: sessionId,
        generation,
        messages: [],
      };
      if (decoded.reason === 'cursor_stale') {
        failure.recovery_cursor = encodeSessionPageCursor({
          sessionId,
          generation,
          direction,
          orderKey: direction === 'older' ? '\uffff' : '\u0001',
          stableKey: direction === 'older' ? '\uffff' : '\u0001',
        }, { secret: cursorSecret });
        failure.recovery_strategy = direction === 'older' ? 'restart_newest' : 'restart_oldest';
      }
      return failure;
    }
    decodedCursor = decoded.cursor;
  }

  const maxRows = Math.min(
    MAX_SESSION_ROWS_PER_PAGE,
    (turnLimit * MAX_ROWS_PER_TURN_WINDOW) + 1,
  );
  const maxInlineTextBytes = Math.max(256, Math.min(byteLimit >> 1, DEFAULT_SESSION_PAGE_BYTES >> 1));
  const rows = [];
  let scanCursor = decodedCursor;
  let chunkLimit = Math.min(maxRows, turnLimit + 1);
  let sourceExhausted = false;
  let sourceLimitHit = false;
  while (rows.length < maxRows) {
    const currentLimit = Math.min(chunkLimit, maxRows - rows.length);
    const params = [maxInlineTextBytes, sessionId];
    if (scanCursor) params.push(scanCursor.orderKey, scanCursor.orderKey, scanCursor.stableKey);
    if (scanCursor?.skipTurnId) params.push(scanCursor.skipTurnId);
    params.push(currentLimit);
    let chunk;
    try {
      chunk = db.prepare(messageQuery(
        direction,
        Boolean(scanCursor),
        Boolean(scanCursor?.skipTurnId),
      )).all(...params);
    } catch (err) {
      return withMetricSourceRows({
        ok: false,
        source: 'ctm-db',
        session_id: sessionId,
        generation,
        reason: /locked|busy/i.test(String(err?.message || '')) ? 'range_db_busy' : 'range_query_failed',
        retryable: /locked|busy/i.test(String(err?.message || '')),
        messages: [],
      }, rows.length);
    }
    rows.push(...chunk);
    if (now() >= expiresAt) {
      return withMetricSourceRows(deadlineFailure(sessionId, generation), rows.length);
    }
    if (chunk.length < currentLimit) {
      sourceExhausted = true;
      break;
    }
    const observedTurnCount = groupContiguousTurns(rows).length;
    if (observedTurnCount > turnLimit) break;
    const edge = chunk[chunk.length - 1];
    if (!edge) {
      sourceExhausted = true;
      break;
    }
    scanCursor = {
      orderKey: edge.position_key,
      stableKey: edge.stable_key,
      skipTurnId: decodedCursor?.skipTurnId || '',
    };
    const rowsPerObservedTurn = Math.max(
      1,
      Math.ceil(rows.length / Math.max(1, observedTurnCount)),
    );
    const missingProbeTurns = Math.max(1, (turnLimit + 1) - observedTurnCount);
    chunkLimit = Math.min(
      maxRows - rows.length,
      Math.max(turnLimit + 1, missingProbeTurns * rowsPerObservedTurn),
    );
  }
  sourceLimitHit = !sourceExhausted
    && rows.length >= maxRows
    && groupContiguousTurns(rows).length <= turnLimit;

  const currentGeneration = resolveSessionGeneration(db, sessionId);
  if (currentGeneration !== generation) {
    return withMetricSourceRows(staleGenerationFailure({
      sessionId,
      generation: currentGeneration,
      direction,
      cursorSecret,
    }), rows.length);
  }

  let groups = groupContiguousTurns(rows);
  const incompleteFirstTurn = sourceLimitHit && groups.length === 1;
  if (sourceLimitHit && groups.length > 1) groups = groups.slice(0, -1);
  const acceptedGroups = [];
  let truncatedReason = null;
  const base = {
    ok: true,
    source: 'ctm-db',
    session_id: sessionId,
    generation,
    messages: [],
    range: { first_key: null, last_key: null, direction },
    has_more: false,
    next_cursor: null,
    encoded_bytes: 0,
    truncated_reason: null,
    coverage_proof: null,
    transfer: {
      projection: 'envelope',
      served_from: 'conversation_text_items_v2',
      raw_payloads_persisted: false,
    },
  };

  for (const group of groups.slice(0, turnLimit)) {
    let envelopes = incompleteFirstTurn
      ? [rowLimitedTurnEnvelope(group, sessionId)]
      : group.rows.map(rowToEnvelope);
    const candidate = [...acceptedGroups, { ...group, envelopes }];
    const messages = candidate.flatMap((entry) => entry.envelopes).sort(compareEnvelopeOrder);
    const oldest = messages[0];
    const newest = messages[messages.length - 1];
    const probe = {
      ...base,
      messages,
      range: {
        first_key: oldest?.order_key || null,
        last_key: newest?.order_key || null,
        direction,
      },
      has_more: true,
      next_cursor: 'x'.repeat(180),
      coverage_proof: 'x'.repeat(43),
    };
    if (pageBytes(probe) > byteLimit && acceptedGroups.length === 0) {
      envelopes = group.rows.map((row) => oversizedEnvelope(rowToEnvelope({ ...row, text: null }), row.text_bytes));
      const stubProbe = {
        ...probe,
        messages: envelopes.sort(compareEnvelopeOrder),
      };
      if (pageBytes(stubProbe) > byteLimit) {
        const first = envelopes[0] || {};
        envelopes = [{
          source: 'ctm-db',
          source_table: 'conversation_text_items_v2',
          session_id: sessionId,
          conversation_id: sessionId,
          stable_key: first.stable_key || group.turnId,
          turn_id: group.turnId,
          order_key: first.order_key || '',
          role: 'unknown',
          kind: 'turn_stub',
          omitted: true,
          omission_reason: 'turn_exceeds_byte_budget',
          payload: {
            available: false,
            raw_bytes: group.rows.reduce((sum, row) => sum + (Number(row.text_bytes) || 0), 0),
            details_available_from: 'canonical_provider_transcript',
            reason: 'not_persisted_in_ctm',
          },
        }];
      }
    } else if (pageBytes(probe) > byteLimit) {
      truncatedReason = 'byte_limit';
      break;
    }
    acceptedGroups.push({ ...group, envelopes });
  }

  const messages = acceptedGroups.flatMap((entry) => entry.envelopes).sort(compareEnvelopeOrder);
  const acceptedRows = acceptedGroups.flatMap((entry) => entry.rows);
  const edgeRow = direction === 'older'
    ? acceptedRows.reduce(minOrderRow, null)
    : acceptedRows.reduce(maxOrderRow, null);
  const moreGroups = groups.length > acceptedGroups.length || sourceLimitHit;
  const hasMore = Boolean(edgeRow) && (moreGroups || truncatedReason === 'byte_limit');
  const first = messages[0] || null;
  const last = messages[messages.length - 1] || null;
  const nextCursor = hasMore ? encodeSessionPageCursor({
    sessionId,
    generation,
    direction,
    orderKey: incompleteFirstTurn
      ? (decodedCursor?.orderKey || (direction === 'older' ? '\uffff' : '\u0001'))
      : edgeRow.position_key,
    stableKey: incompleteFirstTurn
      ? (decodedCursor?.stableKey || (direction === 'older' ? '\uffff' : '\u0001'))
      : edgeRow.stable_key,
    skipTurnId: incompleteFirstTurn ? acceptedGroups[0]?.turnId : '',
  }, { secret: cursorSecret }) : null;
  const result = {
    ...base,
    messages,
    range: {
      first_key: first?.order_key || null,
      last_key: last?.order_key || null,
      direction,
    },
    has_more: hasMore,
    next_cursor: nextCursor,
    truncated_reason: truncatedReason || (sourceLimitHit ? 'row_limit' : null),
    coverage_proof: coverageProof({
      secret: cursorSecret,
      sessionId,
      generation,
      direction,
      firstKey: first?.order_key || '',
      lastKey: last?.order_key || '',
      count: messages.length,
    }),
  };
  withMetricSourceRows(result, rows.length);
  pageBytes(result);
  if (result.encoded_bytes > byteLimit && result.messages.length) {
    const failure = {
      ...base,
      messages: [],
      has_more: true,
      next_cursor: options.cursor || null,
      truncated_reason: 'byte_limit_too_small',
      coverage_proof: coverageProof({
        secret: cursorSecret, sessionId, generation, direction, firstKey: '', lastKey: '', count: 0,
      }),
      encoded_bytes: 0,
    };
    withMetricSourceRows(failure, rows.length);
    pageBytes(failure);
    return failure;
  }
  return result;
}

function rowLimitedTurnEnvelope(group, sessionId) {
  const ordered = [...group.rows].sort((left, right) => {
    const byPosition = String(left.position_key || '').localeCompare(String(right.position_key || ''));
    return byPosition || String(left.stable_key || '').localeCompare(String(right.stable_key || ''));
  });
  const first = ordered[0] || {};
  return {
    source: 'ctm-db',
    source_table: 'conversation_text_items_v2',
    session_id: sessionId,
    conversation_id: sessionId,
    stable_key: String(first.stable_key || group.turnId),
    turn_id: group.turnId,
    order_key: String(first.position_key || ''),
    role: 'unknown',
    kind: 'turn_stub',
    omitted: true,
    omission_reason: 'turn_exceeds_row_budget',
    payload: {
      available: false,
      raw_bytes_at_least: group.rows.reduce(
        (sum, row) => sum + (Number(row.text_bytes) || 0),
        0,
      ),
      details_available_from: 'canonical_provider_transcript',
      reason: 'not_persisted_in_ctm',
    },
  };
}

function compareEnvelopeOrder(left, right) {
  const order = String(left.order_key || '').localeCompare(String(right.order_key || ''));
  if (order !== 0) return order;
  return String(left.stable_key || '').localeCompare(String(right.stable_key || ''));
}

function minOrderRow(current, row) {
  if (!current) return row;
  const order = String(row.position_key).localeCompare(String(current.position_key));
  if (order < 0 || (order === 0 && String(row.stable_key).localeCompare(String(current.stable_key)) < 0)) return row;
  return current;
}

function maxOrderRow(current, row) {
  if (!current) return row;
  const order = String(row.position_key).localeCompare(String(current.position_key));
  if (order > 0 || (order === 0 && String(row.stable_key).localeCompare(String(current.stable_key)) > 0)) return row;
  return current;
}

module.exports = {
  SESSION_PAGE_CURSOR_VERSION,
  SESSION_PROJECTION_GENERATION,
  DEFAULT_SESSION_PAGE_BYTES,
  HARD_SESSION_PAGE_BYTES,
  DEFAULT_SESSION_TURN_LIMIT,
  MAX_SESSION_TURN_LIMIT,
  MAX_SESSION_ROWS_PER_PAGE,
  defaultCursorSecret,
  encodeSessionPageCursor,
  decodeSessionPageCursor,
  normalizeByteLimit,
  normalizeTurnLimit,
  getSessionPageMetrics,
  resetSessionPageMetrics,
  resolveSessionGeneration,
  readSessionEnvelopePage,
};
