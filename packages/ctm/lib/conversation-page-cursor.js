'use strict';

const CURSOR_VERSION = 2;
const KEYSET_CURSOR_VERSION = 3;
const LEGACY_CURSOR_VERSION = 1;
const MAX_CURSOR_LENGTH = 2048;
const MAX_PAGE_SIZE = 1000;
const DIRECTIONS = new Set(['range', 'older', 'newer']);
const MODES = new Set(['turns', 'messages']);

function _cursorPayload({ sessionId, identity, generation, mode, offset, size, direction }) {
  const id = String(sessionId || '').trim();
  const timelineIdentity = String(identity || '').trim();
  const timelineGeneration = Number(generation);
  const pageMode = String(mode || '').trim();
  const position = Number(offset);
  const pageSize = Number(size);
  const lane = String(direction || '').trim();
  if (!id || !timelineIdentity
      || !Number.isSafeInteger(timelineGeneration) || timelineGeneration < 0
      || !MODES.has(pageMode)
      || !Number.isSafeInteger(position) || position < 0
      || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE
      || !DIRECTIONS.has(lane)) return null;
  return {
    v: CURSOR_VERSION,
    s: id,
    i: timelineIdentity,
    g: timelineGeneration,
    m: pageMode,
    o: position,
    n: pageSize,
    d: lane,
  };
}

function encodeConversationPageCursor(input) {
  const payload = _cursorPayload(input || {});
  if (!payload) return null;
  return Buffer.from(JSON.stringify(payload))
    .toString('base64url');
}

function _parseConversationPageCursor(value) {
  const encoded = String(value || '').trim();
  if (!encoded || encoded.length > MAX_CURSOR_LENGTH) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function _v3CursorPayload({
  sessionId, timelineId, rangeEpoch, mode, direction, edge, turnContinuation = null,
} = {}) {
  const id = String(sessionId || '').trim();
  const timeline = String(timelineId || '').trim();
  const epoch = Number(rangeEpoch);
  const pageMode = String(mode || '').trim();
  const lane = String(direction || '').trim();
  const orderKey = String(edge?.orderKey || '').trim();
  const rowUuid = String(edge?.rowUuid || '').trim();
  if (!id || !timeline
      || !Number.isSafeInteger(epoch) || epoch < 0
      || !MODES.has(pageMode) || !DIRECTIONS.has(lane)
      || !orderKey || !rowUuid) return null;
  return {
    v: KEYSET_CURSOR_VERSION,
    s: id,
    i: timeline,
    r: epoch,
    m: pageMode,
    d: lane,
    e: { o: orderKey, u: rowUuid },
    ...(turnContinuation && typeof turnContinuation === 'object'
      ? { t: turnContinuation }
      : {}),
  };
}

function encodeConversationPageCursorV3(input) {
  const payload = _v3CursorPayload(input);
  if (!payload) return null;
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

function validateConversationPageCursorV3(value, expected = {}) {
  const parsed = _parseConversationPageCursor(value);
  if (!parsed) return { ok: false, error: 'invalid_cursor', field: 'token' };
  const normalized = _v3CursorPayload({
    sessionId: parsed.s,
    timelineId: parsed.i,
    rangeEpoch: parsed.r,
    mode: parsed.m,
    direction: parsed.d,
    edge: { orderKey: parsed.e?.o, rowUuid: parsed.e?.u },
    turnContinuation: parsed.t,
  });
  if (!normalized || parsed.v !== KEYSET_CURSOR_VERSION) {
    return { ok: false, error: 'invalid_cursor', field: 'version' };
  }
  const bindings = [
    ['sessionId', normalized.s, String(expected.sessionId || '').trim()],
    ['timelineId', normalized.i, String(expected.timelineId || '').trim()],
    ['rangeEpoch', normalized.r, Number(expected.rangeEpoch)],
    ['mode', normalized.m, String(expected.mode || '').trim()],
    ['direction', normalized.d, String(expected.direction || '').trim()],
  ];
  for (const [field, actual, wanted] of bindings) {
    if (actual !== wanted) return { ok: false, error: 'stale_cursor', field };
  }
  return {
    ok: true,
    cursor: {
      version: KEYSET_CURSOR_VERSION,
      sessionId: normalized.s,
      timelineId: normalized.i,
      rangeEpoch: normalized.r,
      mode: normalized.m,
      direction: normalized.d,
      edge: { orderKey: normalized.e.o, rowUuid: normalized.e.u },
      turnContinuation: normalized.t || null,
    },
  };
}

function decodeConversationPageCursorV3(value, expected = {}) {
  const result = validateConversationPageCursorV3(value, expected);
  return result.ok ? result.cursor : null;
}

function validateConversationPageCursor(value, expected = {}) {
  const parsed = _parseConversationPageCursor(value);
  if (!parsed) return { ok: false, error: 'invalid_cursor', field: 'token' };
  if (parsed.v === LEGACY_CURSOR_VERSION && expected.allowLegacy === true) {
    const legacyOffset = Number(parsed.o);
    if (String(parsed.s || '') !== String(expected.sessionId || '').trim()) {
      return { ok: false, error: 'stale_cursor', field: 'sessionId' };
    }
    if (String(parsed.d || '') !== String(expected.direction || '')) {
      return { ok: false, error: 'stale_cursor', field: 'direction' };
    }
    if (!Number.isSafeInteger(legacyOffset) || legacyOffset < 0) {
      return { ok: false, error: 'invalid_cursor', field: 'offset' };
    }
    return {
      ok: true,
      cursor: {
        version: LEGACY_CURSOR_VERSION,
        sessionId: String(parsed.s),
        offset: legacyOffset,
        direction: String(parsed.d),
      },
    };
  }
  const normalized = _cursorPayload({
    sessionId: parsed.s,
    identity: parsed.i,
    generation: parsed.g,
    mode: parsed.m,
    offset: parsed.o,
    size: parsed.n,
    direction: parsed.d,
  });
  if (!normalized || parsed.v !== CURSOR_VERSION) {
    return { ok: false, error: 'invalid_cursor', field: 'version' };
  }
  const bindings = [
    ['sessionId', normalized.s, String(expected.sessionId || '').trim()],
    ['identity', normalized.i, String(expected.identity || '').trim()],
    ['generation', normalized.g, Number(expected.generation)],
    ['mode', normalized.m, String(expected.mode || '').trim()],
    ['direction', normalized.d, String(expected.direction || '').trim()],
  ];
  for (const [field, actual, wanted] of bindings) {
    if (actual !== wanted) return { ok: false, error: 'stale_cursor', field };
  }
  const maxOffset = Number(expected.maxOffset);
  if (Number.isSafeInteger(maxOffset) && maxOffset >= 0
      && normalized.o + normalized.n > maxOffset) {
    return { ok: false, error: 'stale_cursor', field: 'offset' };
  }
  return {
    ok: true,
    cursor: {
      version: CURSOR_VERSION,
      sessionId: normalized.s,
      identity: normalized.i,
      generation: normalized.g,
      mode: normalized.m,
      offset: normalized.o,
      size: normalized.n,
      direction: normalized.d,
    },
  };
}

function decodeConversationPageCursor(value, expected = {}) {
  const result = validateConversationPageCursor(value, expected);
  return result.ok ? result.cursor : null;
}

function addConversationPageCursors(page, {
  sessionId, identity, generation, mode, offset, limit, rangeOffset,
} = {}) {
  const source = page && typeof page === 'object' ? page : {};
  const pageOffset = Math.max(0, Number.isSafeInteger(Number(rangeOffset))
    ? Number(rangeOffset)
    : (Number(source.range_offset) || Number(offset) || 0));
  const pageSize = Math.max(0, Number(source.turn_count || source.messages?.length || 0) || 0);
  if (pageSize === 0) {
    const { residual_ranges: _residualRanges, exact_range_complete: _exactComplete, ...emptySource } = source;
    return { ...emptySource, rangeCursor: null, olderCursor: null, newerCursor: null };
  }
  const total = Math.max(pageOffset + pageSize, Number(source.total) || 0);
  const olderSize = Math.min(pageSize, pageOffset);
  const newerOffset = pageOffset + pageSize;
  const newerSize = Math.min(pageSize, Math.max(0, total - newerOffset));
  const common = { sessionId, identity, generation, mode, size: pageSize };
  const gaps = Array.isArray(source.residual_ranges)
    ? source.residual_ranges.map((range) => ({
      evidence: 'residual_range',
      lowerBound: range.lowerBound || null,
      upperBound: range.upperBound || null,
      estimatedTurnCount: Math.max(1, Number(range.estimatedTurnCount || range.size) || 1),
      rangeCursor: encodeConversationPageCursor({
        sessionId, identity, generation, mode,
        offset: Number(range.offset), size: Number(range.size), direction: 'range',
      }),
    })).filter((gap) => gap.rangeCursor)
    : [];
  const { residual_ranges: _residualRanges, exact_range_complete: _exactComplete, ...publicSource } = source;
  return {
    ...publicSource,
    ...(gaps.length ? { gaps } : {}),
    rangeCursor: encodeConversationPageCursor({
      ...common, offset: pageOffset, direction: 'range',
    }),
    olderCursor: olderSize > 0
      ? encodeConversationPageCursor({
        ...common, offset: pageOffset - olderSize, size: olderSize, direction: 'older',
      })
      : null,
    newerCursor: newerSize > 0
      ? encodeConversationPageCursor({
        ...common, offset: newerOffset, size: newerSize, direction: 'newer',
      })
      : null,
  };
}

module.exports = {
  CURSOR_VERSION,
  KEYSET_CURSOR_VERSION,
  LEGACY_CURSOR_VERSION,
  MAX_CURSOR_LENGTH,
  MAX_PAGE_SIZE,
  addConversationPageCursors,
  decodeConversationPageCursor,
  decodeConversationPageCursorV3,
  encodeConversationPageCursor,
  encodeConversationPageCursorV3,
  validateConversationPageCursor,
  validateConversationPageCursorV3,
};
