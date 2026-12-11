'use strict';

// The HOME-side dispatcher for the memory read-through wire. It is the ONE place a population read request is
// classified, and it is the boundary that makes the read surface CLOSED: an operation, a basic
// tool, a brain method or an api.read operation that is not in the frozen allowlist is refused
// BEFORE any handler runs, and a forbidden envelope/payload field (a `method`, a `url`, a token, a
// write verb, `plugins`, …) is refused the same way. There is no generic "call this method"
// fallback and no payload-shaped dispatch.
//
// It owns NO policy of its own beyond that vocabulary: every branch calls the REAL implementation —
// mcp-server's executeTool / raw memory search / context entity helper, lib/brain-service's
// readBrain/readApi — through injected dependencies, so tests exercise the same functions the live
// MCP and chat surfaces use.
//
// Every handler runs inside the internal home-read async context (population-readthrough.js's
// `runHomeRead`), so the machine that serves a read never reads through to itself: the flag is an
// in-process AsyncLocalStorage value, is never parsed from the request, and cannot be minted from
// the wire. The wire envelope carries no identity, no method and no write verb — CTM already
// authenticated the caller and pinned the target before it forwarded anything.

const {
  POPULATION_READ_OPERATIONS,
  REMOTE_BASIC_TOOLS,
  BRAIN_READ_METHODS,
  API_READ_OPERATIONS,
  FORBIDDEN_ENVELOPE_FIELDS,
  WIRE_VERSION,
  runHomeRead,
} = require('./population-readthrough');

const OPERATION_SET = new Set(POPULATION_READ_OPERATIONS);
const BASIC_TOOL_SET = new Set(REMOTE_BASIC_TOOLS);
const BRAIN_READ_METHOD_SET = new Set(BRAIN_READ_METHODS);
const API_READ_OPERATION_SET = new Set(API_READ_OPERATIONS);

// The memory.search payload is a FIXED projection — a caller cannot smuggle extra search options
// (in particular `plugins`, which would forward plugin search providers to the home) into the raw
// search.
const MEMORY_SEARCH_KEYS = Object.freeze(['query', 'limit', 'filters', 'hybrid', 'terms', 'embeddingTimeoutMs']);
// Every operation's payload is a CLOSED projection: an unknown key (a rogue `method`, `plugins`,
// `sql`, `token`, `write`, …) is refused before any handler runs, so there is no generic
// method/URL pass-through — not even through the operation that legitimately names a tool or a
// method.
const PAYLOAD_KEYS = Object.freeze({
  'memory.search': MEMORY_SEARCH_KEYS,
  'context.entities': Object.freeze(['name', 'limit']),
  'context.knowledge': Object.freeze(['query', 'limit']),
  'basic.tool': Object.freeze(['name', 'args']),
  'brain.read': Object.freeze(['method', 'args']),
  'api.read': Object.freeze(['operation', 'payload']),
  // The box-resolved scope of a recall/read. These names are the wire contract with
  // CTM's mirrored PAYLOAD_KEYS and are deliberately NOT the forbidden spellings (`scope`, `owner`,
  // `session`): there is no field a caller could use to widen their reach, and `native_memory` is
  // never a wire field — a trusted native binding is the BOX's local checkout proof.
  // `type` is the OPTIONAL closed knowledge-type filter the
  // box's own recall resolves (`'routing'`). It is a name, never a scope: it can only NARROW what the
  // proved caller already reaches, so it is not one of the forbidden spellings and cannot widen reach.
  'agent_memory.recall': Object.freeze(['query', 'limit', 'session_id', 'repository_id', 'memory_repository_id', 'allow_global', 'type']),
  'agent_memory.read': Object.freeze(['id', 'session_id', 'repository_id', 'allow_global']),
});
const MAX_QUERY_LENGTH = 4000;

// The caller's PORTABLE repository identity (`memory-repository:v1:<64
// hex>`) is the ONE wire value that names the same repository on every pool member, so its SHAPE is
// checked at the closed-list boundary — a malformed id is refused rather than coerced into a value
// that would scope the home read differently. Absent/null is the ordinary "no portable identity".
const PORTABLE_REPOSITORY_ID = /^memory-repository:v1:[0-9a-f]{64}$/;

function _portableRepositoryIdOk(value) {
  return value === undefined || value === null
    || (typeof value === 'string' && PORTABLE_REPOSITORY_ID.test(value));
}

// The closed knowledge-type vocabulary a recall may filter on, read LAZILY from the
// module that OWNS it (`brain/agent-memory-writing.js#TYPES` — the same list the write door validates
// against and the recall itself re-checks). Requiring it lazily keeps this dispatcher's static import
// graph exactly as it was: it is loaded on paths that never touch a brain.
let recallTypesCache = null;
function recallTypes() {
  if (recallTypesCache === null) recallTypesCache = require('../brain/agent-memory-writing').TYPES;
  return recallTypesCache;
}

// Absent/null/blank is the ordinary "no filter"; anything else must be one of the closed types, so an
// unknown value is refused rather than forwarded into a read that would answer unfiltered.
function _recallTypeOk(value) {
  if (value === undefined || value === null) return true;
  return typeof value === 'string' && recallTypes().includes(value);
}

const READ_STATUS = Object.freeze({
  population_read_request_invalid: 400,
  population_read_payload_invalid: 400,
  population_read_unsupported_version: 400,
  population_read_operation_not_allowed: 400,
  population_read_tool_not_allowed: 400,
  population_read_method_not_allowed: 400,
  population_read_forbidden_field: 400,
  population_read_request_too_large: 413,
  population_read_result_too_large: 413,
  population_read_home_unavailable: 503,
  population_read_failed: 500,
});

function statusForCode(code) {
  return READ_STATUS[String(code || '')] || 500;
}

// A refusal carries the business code, its status and at most these closed fields — never a copy of
// the caller's request.
const SAFE_REFUSAL_FIELDS = Object.freeze(['field', 'tool', 'method', 'operation', 'error', 'code']);

function refuse(code, extra = {}) {
  const body = { ok: false, code: String(code), status: statusForCode(code) };
  for (const field of SAFE_REFUSAL_FIELDS) if (extra[field] !== undefined) body[field] = extra[field];
  return body;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function _mcpServer() {
  return require('../mcp-server');
}

function _brainService() {
  return require('../lib/brain-service');
}

function _brain() {
  return require('../brain');
}

function _depsFor(overrides = {}) {
  return {
    executeTool: overrides.executeTool || ((name, args, context) => _mcpServer().executeTool(name, args, context)),
    rawMemorySearch: overrides.rawMemorySearch || ((args) => _mcpServer()._rawMemorySearch(args)),
    rawContextEntities: overrides.rawContextEntities || ((name, limit) => _mcpServer()._rawContextEntities(name, limit)),
    readBrain: overrides.readBrain || ((method, args, options) => _brainService().readBrain(method, args, options)),
    readApi: overrides.readApi || ((operation, payload, options) => _brainService().readApi(operation, payload, options)),
    scheduleMemoryRecall: overrides.scheduleMemoryRecall || ((rows) => require('./recall-accounting').scheduleMemoryRecall(rows, { toolName: 'search_memories', logger: console })),
    recordKnowledgeRecall: overrides.recordKnowledgeRecall || ((ids) => require('../loops/brain-write').brainWrite('recordKnowledgeRecall', ids, { surface: 'mcp' })),
    // The SAME store the local tools read (brain/agent-memory-recall.js) — the home runs the
    // real recall/read with the EXPLICIT scope the caller's box sent, and never re-derives identity
    // from its own CTM (there is no CTM call anywhere on this path).
    recallAgentMemory: overrides.recallAgentMemory || ((args) => require('../brain/agent-memory-recall').recallAgentMemory(args)),
    readAgentMemory: overrides.readAgentMemory || ((args) => require('../brain/agent-memory-recall').readAgentMemory(args)),
    brain: overrides.brain || _brain(),
    currentAssignmentDigest: overrides.currentAssignmentDigest || null,
  };
}

/**
 * Validate the wire envelope. This runs FIRST, against the original types, so a malformed or
 * forbidden request costs no memory read at all.
 */
function validateRequest(request) {
  if (!isPlainObject(request)) return refuse('population_read_request_invalid');
  if (Number(request.v) !== WIRE_VERSION) return refuse('population_read_unsupported_version');
  const operation = typeof request.operation === 'string' ? request.operation : '';
  if (!OPERATION_SET.has(operation)) return refuse('population_read_operation_not_allowed', { operation });
  for (const field of FORBIDDEN_ENVELOPE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(request, field)) return refuse('population_read_forbidden_field', { field });
  }
  const payload = request.payload === undefined ? {} : request.payload;
  if (!isPlainObject(payload)) return refuse('population_read_payload_invalid');
  const allowed = PAYLOAD_KEYS[operation] || [];
  for (const field of Object.keys(payload)) {
    if (!allowed.includes(field)) return refuse('population_read_forbidden_field', { field });
  }
  // The one payload value whose SHAPE is part of the contract (only
  // `agent_memory.recall` may carry it) is refused here, before any handler runs.
  if (!_portableRepositoryIdOk(payload.memory_repository_id)) {
    return refuse('population_read_payload_invalid', { field: 'memory_repository_id' });
  }
  // The same treatment for the recall's OPTIONAL type filter — a value outside the
  // store's closed TYPES is refused HERE, before any handler runs, so a home can never be asked for a
  // candidate set it would have to answer unfiltered.
  if (!_recallTypeOk(payload.type)) {
    return refuse('population_read_payload_invalid', { field: 'type' });
  }
  return { ok: true, operation, payload };
}

function _limit(value, fallback, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, 1), max);
}

function _query(value) {
  const text = typeof value === 'string' ? value : '';
  return text.length > MAX_QUERY_LENGTH ? text.slice(0, MAX_QUERY_LENGTH) : text;
}

// memory.search -> the SAME raw search the local MCP tool uses, with `plugins: false` fixed: plugin
// search providers are the CALLER's local concern and are never consulted here. The home records
// the recall (exactly as any local read of this brain does) and returns the raw result verbatim.
async function handleMemorySearch(payload, deps) {
  const args = { plugins: false };
  for (const key of MEMORY_SEARCH_KEYS) if (payload[key] !== undefined) args[key] = payload[key];
  if (args.query !== undefined) args.query = _query(args.query);
  if (args.limit !== undefined) args.limit = _limit(args.limit, 50, 200);
  args.filters = isPlainObject(args.filters) ? args.filters : {};
  const raw = await deps.rawMemorySearch(args);
  const result = isPlainObject(raw)
    ? raw
    : { results: [], source: { source: 'memda-memory', ok: false, reason: 'population_read_failed', count: 0 } };
  if (Array.isArray(result.results) && result.results.length) {
    try { deps.scheduleMemoryRecall(result.results); } catch { /* expected: recall accounting is best-effort and must never fail a read */ }
  }
  return { ok: true, result };
}

async function handleContextEntities(payload, deps) {
  const name = _query(payload.name);
  const limit = _limit(payload.limit, 5, 50);
  const result = await deps.rawContextEntities(name, limit);
  return { ok: true, result: isPlainObject(result) ? result : { ok: false, source: 'memda-entities', results: [], count: 0 } };
}

// context.knowledge -> brain.searchKnowledge with FIXED params (the current-state selection is one
// of them: this operation IS the auto-context knowledge read, and a caller switch is not part of the
// closed `{query, limit}` payload projection), then the existing knowledge recall is recorded HERE
// (and only here) when actual facts came back.
async function handleContextKnowledge(payload, deps) {
  const query = _query(payload.query);
  const limit = _limit(payload.limit, 5, 50);
  const facts = await deps.brain.searchKnowledge({ query, limit, context_selection: true });
  const rows = Array.isArray(facts) ? facts : [];
  if (rows.length) {
    const ids = rows.map((row) => row && row.id).filter((id) => id !== undefined && id !== null);
    if (ids.length) {
      try { await deps.recordKnowledgeRecall(ids); } catch (err) { console.warn('[mcp] knowledge recall not recorded:', err.message); }
    }
  }
  return { ok: true, result: { facts: rows } };
}

async function handleBasicTool(payload, deps) {
  const name = typeof payload.name === 'string' ? payload.name : '';
  if (!BASIC_TOOL_SET.has(name)) return refuse('population_read_tool_not_allowed', { tool: name });
  const args = isPlainObject(payload.args) ? payload.args : {};
  const result = await deps.executeTool(name, args, { internal: true, source: 'population-read', populationHomeRead: true });
  return { ok: true, result: result === undefined ? null : result };
}

async function handleBrainRead(payload, deps) {
  const method = typeof payload.method === 'string' ? payload.method : '';
  if (!BRAIN_READ_METHOD_SET.has(method)) return refuse('population_read_method_not_allowed', { method });
  const args = Array.isArray(payload.args) ? payload.args : [];
  const result = await deps.readBrain(method, args, { populationHomeRead: true });
  return { ok: true, result: result === undefined ? null : result };
}

async function handleApiRead(payload, deps) {
  const operation = typeof payload.operation === 'string' ? payload.operation : '';
  if (!API_READ_OPERATION_SET.has(operation)) return refuse('population_read_operation_not_allowed', { operation });
  const apiPayload = isPlainObject(payload.payload) ? payload.payload : {};
  const result = await deps.readApi(operation, apiPayload, { populationHomeRead: true });
  return { ok: true, result: result === undefined ? null : result };
}

// The EXPLICIT scope a recall/read carries, validated here and nowhere
// re-derived. The box already proved the caller against its own CTM; the home only bounds the
// values it was handed — a missing session id is a refusal (never "search everything"), and
// `native_memory` is fixed to null because a trusted native binding is the BOX's local proof and is
// deliberately not part of this wire.
function _agentMemoryIdentity(payload, options = {}) {
  const sessionId = _query(payload.session_id);
  return {
    session_id: sessionId,
    repository_id: typeof payload.repository_id === 'string' && payload.repository_id ? payload.repository_id : null,
    // The portable identity the caller's box proved (already shape-checked at the
    // wire boundary), plus the caller CLASS: this read is served FOR another machine, so the stamped
    // branch applies to every row the serving brain holds, not only to foreign-origin ones.
    memory_repository_id: payload.memory_repository_id === undefined ? null : payload.memory_repository_id,
    remote_caller: options.remoteCaller === true,
    allow_global: payload.allow_global === true,
    native_memory: null,
  };
}

async function handleAgentMemoryRecall(payload, deps) {
  const identity = _agentMemoryIdentity(payload, { remoteCaller: true });
  if (!identity.session_id) return refuse('population_read_payload_invalid', { field: 'session_id' });
  // The box's own type filter, already proved to be in the closed set by
  // `validateRequest`. It is added to the store call ONLY when the caller sent one, so an untyped
  // request keeps the exact argument object every existing caller (and spy) has always seen.
  const recallArgs = {
    query: _query(payload.query),
    limit: _limit(payload.limit, 5, 10),
    identity,
  };
  if (typeof payload.type === 'string' && payload.type) recallArgs.type = payload.type;
  const recalled = await deps.recallAgentMemory(recallArgs);
  return { ok: true, result: isPlainObject(recalled) ? recalled : { status: 'degraded', notes: [], diagnostics: [] } };
}

async function handleAgentMemoryRead(payload, deps) {
  const identity = _agentMemoryIdentity(payload);
  if (!identity.session_id) return refuse('population_read_payload_invalid', { field: 'session_id' });
  const id = _query(payload.id);
  if (!id) return refuse('population_read_payload_invalid', { field: 'id' });
  const read = await deps.readAgentMemory({ id, identity });
  return { ok: true, result: isPlainObject(read) ? read : null };
}

const HANDLERS = Object.freeze({
  'memory.search': handleMemorySearch,
  'context.entities': handleContextEntities,
  'context.knowledge': handleContextKnowledge,
  'basic.tool': handleBasicTool,
  'brain.read': handleBrainRead,
  'api.read': handleApiRead,
  'agent_memory.recall': handleAgentMemoryRecall,
  'agent_memory.read': handleAgentMemoryRead,
});

/**
 * Dispatch one population read. Returns `{ok:true, operation, result, assignmentDigest}` or
 * `{ok:false, code, status}` — never a thrown error, never a retry: a caller abort or a refusal is
 * final (there is no automatic replay anywhere on this path).
 *
 * `assignmentDigest` here is a VERIFIED value or null — never an echo of whatever the request
 * claimed. The home is not the assignment authority (the pool's CTM is) and this process may hold
 * no verified config cache, so it reports null and the outer CTM layer stamps the digest it
 * actually pinned. The member refuses a response with no digest, so a thinner inner envelope can
 * never be mistaken for a verified one.
 */
async function dispatchPopulationRead(request, overrides = {}) {
  const validated = validateRequest(request);
  if (!validated.ok) return validated;
  const deps = _depsFor(overrides);
  const handler = HANDLERS[validated.operation];
  let outcome;
  try {
    // The internal bypass flag is applied HERE, around the handler's own await chain, and only
    // ever in-process: the request cannot set it.
    outcome = await runHomeRead(
      () => handler(validated.payload, deps),
      { populationReadOperation: validated.operation },
    );
  } catch (err) {
    return refuse('population_read_home_unavailable', { error: String((err && err.message) || err || '') });
  }
  if (!outcome || outcome.ok !== true) {
    return refuse((outcome && outcome.code) || 'population_read_failed', { ...(outcome || {}) });
  }
  let digest = null;
  if (typeof deps.currentAssignmentDigest === 'function') {
    try {
      const value = deps.currentAssignmentDigest();
      digest = typeof value === 'string' && value.trim() ? value.trim() : null;
    } catch { digest = null; } // expected: an unreadable verifier proves nothing, so the field stays null
  }
  return { ok: true, operation: validated.operation, result: outcome.result, assignmentDigest: digest };
}

module.exports = {
  dispatchPopulationRead,
  validateRequest,
  statusForCode,
  READ_STATUS,
  MEMORY_SEARCH_KEYS,
};
