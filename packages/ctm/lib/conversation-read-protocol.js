'use strict';

const Cursor = require('./conversation-page-cursor');
const { normalizeHistoryViewProof } = require('../public/js/history-view-proof');

// The ONE target extractor the worker-stale transport consumes.
// `resumeHistoryViewProof`/`resumeHistoryViewProofError` are protocol-owned names, so this helper
// reads only own DATA descriptors off the ORIGINAL result object -- never a spread (which would run
// a caller getter), never an inherited value, never an arbitrary string -- and a SERVED
// `historyViewProof` is never forwarded. Missing/nonobject/array/unreadable containers yield {}.
const HISTORY_READER_TARGET_PROOF = 'resumeHistoryViewProof';
const HISTORY_READER_TARGET_ERROR = 'resumeHistoryViewProofError';
const HISTORY_READER_TARGET_VIEW = 'conversation-v2';
const HISTORY_READER_TARGET_POPULATION = 'materialized';
const NAMESPACE_READ_FAILED = 'namespace_read_failed';

function _ownData(source, key) {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return null;
    return { value: descriptor.value };
  } catch {
    // A revoked/throwing proxy carries no readable own data; nothing is ever invoked.
    return null;
  }
}

function resumeHistoryObservationFields(value) {
  let holder;
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    holder = value;
  } catch {
    return {};
  }
  const target = _ownData(holder, HISTORY_READER_TARGET_PROOF);
  // No own DATA target at all (missing, inherited or accessor): an error marker alone never
  // manufactures one.
  if (!target) return {};
  const proof = normalizeHistoryViewProof(target.value);
  // The existing codec supplies the frozen eight-scalar DTO; the V2 target is a MATERIALIZED
  // observation, so a valid-but-absent population, a wrong view or any malformed value becomes an
  // own null rather than a relabelled proof.
  if (proof && proof.view === HISTORY_READER_TARGET_VIEW
      && proof.population === HISTORY_READER_TARGET_POPULATION) {
    return { resumeHistoryViewProof: proof };
  }
  const failure = _ownData(holder, HISTORY_READER_TARGET_ERROR);
  if (failure && failure.value === NAMESPACE_READ_FAILED) {
    return { resumeHistoryViewProof: null, resumeHistoryViewProofError: NAMESPACE_READ_FAILED };
  }
  return { resumeHistoryViewProof: null };
}

const FIELD_DROP_FIELDS = Object.freeze([
  'contractVersion', 'messages', 'timeline', 'result', 'coverage', 'rowHwm',
  'timeline.identity', 'timeline.generation', 'timeline.freshness', 'timeline.observedAt',
  'result.status', 'result.source', 'result.reason',
  'coverage.kind', 'coverage.level', 'coverage.complete', 'coverage.authoritative',
  'coverage.generation', 'coverage.lowerBound', 'coverage.upperBound',
  'coverage.rangeCursor', 'coverage.olderCursor', 'coverage.newerCursor', 'coverage.gaps',
]);
const fieldDropsBySource = new Map();
const pendingByReason = new Map();

// Every time a
// degraded/pending envelope is served in place of an authoritative page, tally it here so
// /api/diagnostics/conversation-freshness can show whether a session is wedged serving
// `pendingConversationEnvelope`/`staleCursorEnvelope` bodies instead of real content. Keys are
// low-cardinality (`${source}:${reason}`) -- source and reason are both small closed vocabularies
// already used by the envelope builders.
function recordPendingConversationServe(source, reason) {
  const key = `${String(source || 'unknown').trim() || 'unknown'}:${String(reason || 'unknown').trim() || 'unknown'}`;
  pendingByReason.set(key, (pendingByReason.get(key) || 0) + 1);
}

// Sibling to recordPendingConversationServe: rate-limits the `[conv-serve] refused`
// console line so a session wedged on one reason for hours logs once per (session, reason)
// per interval instead of spamming, while never losing the FIRST occurrence entirely (unlike
// the three deferral reasons memda-history-repair-policy.js:135-139 originally logged
// nothing for). Pure class -- no module-level state of its own, testable directly.
class ConversationRefusalLogger {
  constructor({ intervalMs = 5 * 60 * 1000, maxEntries = 4096 } = {}) {
    this.intervalMs = Math.max(1_000, Number(intervalMs) || 5 * 60 * 1000);
    this.maxEntries = Math.max(16, Number(maxEntries) || 4096);
    this.loggedAt = new Map();
  }

  shouldLog(sessionId, reason, now = Date.now()) {
    const id = String(sessionId || '').trim();
    const r = String(reason || '').trim();
    if (!id || !r) return false;
    const key = `${id}:${r}`;
    const timestamp = Number(now) || Date.now();
    const last = Number(this.loggedAt.get(key) || 0);
    if (last && timestamp - last < this.intervalMs) return false;
    this.loggedAt.set(key, timestamp);
    if (this.loggedAt.size > this.maxEntries) {
      const oldest = this.loggedAt.keys().next().value;
      if (oldest) this.loggedAt.delete(oldest);
    }
    return true;
  }
}

const _refusalLogger = new ConversationRefusalLogger({ intervalMs: 5 * 60 * 1000 });

// Side-effecting wrapper around the pure rate limiter above. Lives here (not in server.js)
// so the `console.warn` call runs in the real module context rather than the vm-sandboxed
// apiSessionMessages body that tests/conversation-read-contract.test.js loads without a
// `console` global.
function logConversationServeRefusal(sessionId, reason, now = Date.now()) {
  if (!_refusalLogger.shouldLog(sessionId, reason, now)) return false;
  const id8 = String(sessionId || '').trim().slice(0, 8);
  console.warn(`[conv-serve] refused reason=${String(reason || 'unknown')} session=${id8}`);
  return true;
}

function canonicalTimelineIdentity(canonicalSessionId, generation) {
  const id = String(canonicalSessionId || '').trim();
  const epoch = Math.max(0, Number(generation) || 0);
  return id ? `${id}:projection-${epoch}` : null;
}

function _recordFieldDrops(source, input) {
  const key = String(source || 'unknown').trim() || 'unknown';
  let counters = fieldDropsBySource.get(key);
  if (!counters) {
    counters = Object.fromEntries(FIELD_DROP_FIELDS.map((field) => [field, 0]));
    fieldDropsBySource.set(key, counters);
  }
  for (const field of FIELD_DROP_FIELDS) {
    const present = field.split('.').reduce((state, part) => (
      state.ok && state.value && typeof state.value === 'object' && Object.hasOwn(state.value, part)
        ? { ok: true, value: state.value[part] }
        : { ok: false, value: undefined }
    ), { ok: true, value: input }).ok;
    if (!present) counters[field] += 1;
  }
}

function missingConversationEnvelopeFields(value) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return FIELD_DROP_FIELDS.filter((field) => !field.split('.').reduce((state, part) => (
    state.ok && state.value && typeof state.value === 'object' && Object.hasOwn(state.value, part)
      ? { ok: true, value: state.value[part] }
      : { ok: false, value: undefined }
  ), { ok: true, value: input }).ok);
}

function recordConversationProtocolFieldDrops(source, fields) {
  const list = Array.isArray(fields) ? fields : [];
  if (list.length === 0) return;
  const key = String(source || 'unknown').trim() || 'unknown';
  let counters = fieldDropsBySource.get(key);
  if (!counters) {
    counters = Object.fromEntries(FIELD_DROP_FIELDS.map((field) => [field, 0]));
    fieldDropsBySource.set(key, counters);
  }
  for (const field of list) {
    if (Object.hasOwn(counters, field)) counters[field] += 1;
  }
}

function _emptyCoverage(overrides = {}) {
  return {
    kind: 'latest-turns',
    level: 'none',
    complete: false,
    authoritative: false,
    generation: null,
    lowerBound: null,
    upperBound: null,
    rangeCursor: null,
    olderCursor: null,
    newerCursor: null,
    gaps: [],
    ...overrides,
  };
}

function ensureV2ConversationEnvelope(value, { source = 'unknown', recordDrops = true } = {}) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  if (recordDrops) _recordFieldDrops(source, input);
  const coverage = input.coverage && typeof input.coverage === 'object'
    ? _emptyCoverage(input.coverage)
    : _emptyCoverage();
  const timeline = input.timeline && typeof input.timeline === 'object'
    ? input.timeline
    : {
        identity: null,
        generation: coverage.generation,
        freshness: 'importing',
        observedAt: new Date().toISOString(),
      };
  const result = input.result && typeof input.result === 'object'
    ? input.result
    : { status: 'degraded', source, reason: 'incomplete_server_envelope' };
  return {
    ...input,
    contractVersion: 2,
    messages: Array.isArray(input.messages) ? input.messages : [],
    timeline,
    result,
    coverage,
    rowHwm: input.rowHwm && typeof input.rowHwm === 'object' ? input.rowHwm : null,
  };
}

function pendingConversationEnvelope({
  source = 'row_import_pending',
  reason = 'canonical_rows_not_ready',
  observedAt = new Date().toISOString(),
  retryAfterMs = 750,
} = {}) {
  recordPendingConversationServe(source, reason);
  return ensureV2ConversationEnvelope({
    contractVersion: 2,
    messages: [],
    timeline: {
      identity: null,
      generation: null,
      freshness: 'importing',
      observedAt,
    },
    result: { status: 'degraded', source, reason, transient: true },
    coverage: _emptyCoverage(),
    rowHwm: null,
    retryAfterMs: Math.max(0, Number(retryAfterMs) || 0),
  }, { source });
}

// The signature takes the caller's ORIGINAL options object (then destructures it the
// same way) so the target extractor can inspect ITS own data descriptors -- a spread here would run
// a caller getter. Every existing default, counter and field is preserved; the extractor result is
// appended last and is {} for the legacy callers that carry no target option.
function staleCursorEnvelope(options = {}) {
  const {
    identity = null,
    generation = null,
    reason = 'timeline',
    observedAt = new Date().toISOString(),
  } = options;
  const epoch = Number.isSafeInteger(Number(generation)) ? Number(generation) : null;
  recordPendingConversationServe('session_message_rows', reason);
  return ensureV2ConversationEnvelope({
    contractVersion: 2,
    messages: [],
    timeline: { identity, generation: epoch, freshness: 'durable', observedAt },
    result: { status: 'stale_cursor', source: 'session_message_rows', reason, transient: true },
    coverage: _emptyCoverage({ generation: epoch }),
    rowHwm: null,
    retryAfterMs: 0,
    ...resumeHistoryObservationFields(options),
  }, { source: 'session_message_rows' });
}

function conversationErrorEnvelope({
  status = 'invalid_request',
  source = 'session_message_rows',
  reason = 'invalid_request',
  observedAt = new Date().toISOString(),
} = {}) {
  return ensureV2ConversationEnvelope({
    contractVersion: 2,
    messages: [],
    timeline: { identity: null, generation: null, freshness: 'unavailable', observedAt },
    result: { status, source, reason },
    coverage: _emptyCoverage(),
    rowHwm: null,
  }, { source });
}

function _messageBound(message) {
  if (!message) return null;
  const historyIndex = Number(message.historyIndex);
  return {
    messageId: String(message.id || ''),
    messageIndex: Number.isSafeInteger(historyIndex) ? historyIndex : null,
  };
}

function authoritativeConversationPage({
  sessionId,
  canonicalSessionId = sessionId,
  mode = 'messages',
  offset = 0,
  limit = 200,
  rowHwm,
  page = {},
  observedAt = new Date().toISOString(),
} = {}) {
  const generation = Math.max(0, Number(rowHwm?.projectionEpoch) || 0);
  const identity = canonicalTimelineIdentity(canonicalSessionId, generation);
  const withCursors = Cursor.addConversationPageCursors(page, {
    sessionId,
    identity,
    generation,
    mode,
    offset,
    limit,
  });
  const messages = Array.isArray(withCursors.messages) ? withCursors.messages : [];
  const complete = Number(offset) === 0 && withCursors.has_more !== true
    && !withCursors.olderCursor && !withCursors.newerCursor;
  const coverage = _emptyCoverage({
    kind: complete ? 'complete' : (Number(offset) > 0 ? 'older-before' : 'latest-turns'),
    level: complete ? 'complete' : 'range',
    complete,
    authoritative: true,
    generation,
    lowerBound: _messageBound(messages[0]),
    upperBound: _messageBound(messages[messages.length - 1]),
    rangeCursor: withCursors.rangeCursor,
    olderCursor: withCursors.olderCursor,
    newerCursor: withCursors.newerCursor,
  });
  return ensureV2ConversationEnvelope({
    ...withCursors,
    contractVersion: 2,
    messages,
    timeline: { identity, generation, freshness: 'durable', observedAt },
    result: { status: 'ok', source: 'session_message_rows', reason: '' },
    coverage,
    rowHwm: rowHwm || null,
  }, { source: 'session_message_rows' });
}

function conversationProtocolDiagnostics() {
  return {
    fieldDropsBySource: Object.fromEntries(
      [...fieldDropsBySource].map(([source, counters]) => [source, { ...counters }]),
    ),
    pendingByReason: Object.fromEntries(pendingByReason),
  };
}

function resetConversationProtocolDiagnostics() {
  fieldDropsBySource.clear();
  pendingByReason.clear();
}

module.exports = {
  authoritativeConversationPage,
  canonicalTimelineIdentity,
  ConversationRefusalLogger,
  conversationErrorEnvelope,
  conversationProtocolDiagnostics,
  ensureV2ConversationEnvelope,
  logConversationServeRefusal,
  missingConversationEnvelopeFields,
  pendingConversationEnvelope,
  recordConversationProtocolFieldDrops,
  recordPendingConversationServe,
  resetConversationProtocolDiagnostics,
  resumeHistoryObservationFields,
  staleCursorEnvelope,
};
