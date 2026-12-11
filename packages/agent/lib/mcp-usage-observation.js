'use strict';

// The closed observation vocabulary for MCP tool-call telemetry.
//
// Why a separate pure module: the root contract (mcp-contract.js) owns the registry
// expression and hands its descriptor names here once, at load, through
// configureToolVocabulary(). The reverse direction -- this lib module requiring the root
// contract -- is a forbidden lib->root edge and a require cycle, so the
// vocabulary arrives as an argument instead of an import.
//
// Cardinality is the whole point: every label that reaches a database key comes from a
// closed set (outcome x surface x client) or collapses to exactly ONE bucket
// (`unknown_tool`, `unknown`, `other`). Arbitrary tool names, client strings or provider
// error text never become a new aggregate key, so an unrelated caller cannot grow the
// ledger's key space. Nothing here reads prompt text, tool arguments, nested payloads or
// truthiness to infer a verdict.
//
// This module imports exactly ONE thing: the pure shared protocol contract
// (packages/shared/agent-memory-contract.js), which itself requires nothing and touches no process state. It
// imports no brain module, no mcp-contract and no memory module.
//
// The tool-layer WRAPPER reasons are a shared closed vocabulary, not a second copy.
// They are unioned into REASON_VALUES below, so a reason the recall tool really reports
// (`caller_unresolved`, `scope_changed`, `scope_unavailable`, `invalid_query`, `invalid_budget`) is
// recognised here instead of collapsing to `other` — while cardinality stays closed and a string
// outside the union still becomes `other` (transport text can never become a key).
const { TOOL_RECALL_REASONS, SOURCE_INTEGRITY_OMISSION_REASONS } = require('@memda/shared/agent-memory-contract');

// The supported client labels. `unknown` is a first-class label, not an absence.
const CLIENT_VALUES = Object.freeze([
  'claude', 'codex', 'gemini', 'cursor', 'opencode', 'dsh', 'unknown', 'supervisor',
]);

// Where the call came from. `automatic` is the CTM hook, `explicit` a direct call,
// `health` a probe, `unknown` a caller that did not say.
const SURFACE_VALUES = Object.freeze(['automatic', 'explicit', 'health', 'unknown']);

// Protocol success is not domain success -- an RPC `ok` and a semantic `ok` are two
// independent facts, recorded in two independent tables.
const OUTCOME_VALUES = Object.freeze(['ok', 'empty', 'degraded', 'refused', 'error', 'unknown']);

// The endorsed semantic reason codes. Deliberately a SMALLER dimension than the richer
// `omission_counts`: these are the observation-level codes a caller may assert without
// reaching into a tool's private envelope. Anything else -- an `http_503` string, an
// object, an array, a raw exception message -- collapses to `other`, so no provider text
// can become a key.
//
// The shared tool-layer wrapper reasons are UNIONED in last, and the union is
// DE-DUPLICATED (first occurrence wins, so the declared observation-level order above is untouched).
// A literal that appears in both lists must be exactly ONE key — the exported list is a label SET, and
// a duplicated entry would misstate its cardinality. `invalid_query` is the one wrapper reason this
// list did not already carry, so it is the one genuine addition.
const REASON_VALUES = Object.freeze([...new Set([
  'other', 'unknown_tool', 'tool_error', 'exception', 'caller_unresolved', 'session_unknown',
  'delegated_worker', 'child_identity', 'stale_identity', 'invalid_context', 'invalid_id',
  'invalid_budget', 'invalid_evidence', 'scope_not_permitted', 'scope_changed',
  'scope_unavailable', 'not_found', 'write_failed', 'source_unavailable',
  'legacy_capture_unverified', 'stale_evidence', 'deadline', 'capacity', 'transport',
  'malformed', 'oversize', 'jsonrpc_error', 'recall_degraded', 'recall_failed',
  // The observation reasons the COVERAGE fallback below can assert.
  // The first block is exactly `GAP_CODES` (lib/linked-coverage.js) — the closed gap vocabulary every
  // derived envelope carries — so `coverage.gaps[0].code` survives as a real reason instead of
  // collapsing to `other`. `member_unavailable` is the fan-out leg's own code
  // (lib/population-fanout.js), which reaches the same envelope; `caller_deadline` is the
  // deadline reason. `no_signal_terms`/`no_candidates`/`budget_omitted` are the `memda_memory_recall`
  // empty reasons minted (a later step adds `candidates_withheld`, carried in through `TOOL_RECALL_REASONS`
  // below).
  'more_before', 'more_after', 'more_replies', 'more_results', 'truncated_bytes',
  'names_unresolved', 'permission_denied', 'home_unavailable', 'machine_not_searched',
  'member_unavailable', 'caller_deadline',
  // The local-first late path's gap code, now surfaced by the derived
  // envelope (lib/linked-coverage-derive.js#failedSourceGaps) so a late answer records its real reason.
  'home_read_late',
  'no_signal_terms', 'no_candidates', 'budget_omitted',
  ...TOOL_RECALL_REASONS,
  // The shared SOURCE-INTEGRITY omission vocabulary. A recall that omits a note
  // because its own proof no longer holds (`source_authority_unproved`, `source_authority_changed`,
  // `assertion_unverified`) must survive automatic backend normalization as a real reason rather than
  // collapsing to `other` — while the set stays CLOSED, so no source id, hash or free error text can
  // ever become a key.
  ...SOURCE_INTEGRITY_OMISSION_REASONS,
])]);

// The one label an unrecognised tool name collapses to (cardinality guard).
const UNKNOWN_TOOL = 'unknown_tool';

// Exact recognised TOP-LEVEL domain statuses and the semantic outcome each one means. A
// status is read only as a plain string property of the result object; nothing else about
// the result participates.
const STATUS_OUTCOMES = Object.freeze({
  ok: 'ok',
  empty: 'empty',
  degraded: 'degraded',
  refused: 'refused',
  error: 'error',
});

// The ROW COUNT of a read tool's result, for the five tools whose
// served payload is one array of rows. It exists only so a coverage-bearing result with no top-level
// status can be told apart as empty/ok HONESTLY: a tool whose payload is a single object (or whose
// rows live in a nested field this map does not name) is deliberately absent and stays `unknown`
// rather than being guessed at. `null` means "this result does not say" — never zero.
//
// The key set is the contract: tests-integration/mcp-usage-observation-coverage.test.js compares it
// (plus the explicitly listed coverage-only tools) against the derivation table in
// lib/linked-coverage-derive.js, so a NEW derived read tool fails that test until someone decides
// whether it counts rows here.
const RESULT_COUNT = Object.freeze({
  search_memories: (r) => (Array.isArray(r.results) ? r.results.length : null),
  memda_lookup_context: (r) => (Array.isArray(r.memory_results) ? r.memory_results.length : null),
  entity_search: (r) => (Array.isArray(r.entities) ? r.entities.length : null),
  knowledge_query: (r) => (Array.isArray(r.entries) ? r.entries.length : null),
  knowledge_timeline: (r) => (Array.isArray(r.timeline) ? r.timeline.length : null),
});

// The two read tools whose answer is NOT one flat top-level row array, but
// whose DERIVED coverage envelope already carries the count the derivation measured — `fetched.count`
// is the rows the reader fetched (lib/linked-coverage.js#buildCoverage, built by
// lib/linked-coverage-derive.js from the page the tool returned). `memda_get_session` answered with
// one page envelope and `memda_search_sessions` with one ranked fleet page, so a COMPLETE envelope
// with zero fetched rows is an EMPTY answer and one with rows is `ok` — never `unknown`.
//
// Deliberately a SECOND, narrower map rather than entries in RESULT_COUNT: RESULT_COUNT counts a
// top-level array off the RESULT, and the decision record for the other coverage-carrying readers
// (entity_graph, list_people, memda_context_pack, memda_context_hint, memda_github_read,
// memda_github_search, hub_list, the imessage pages) is that a count taken from their payload would
// claim more than the reader knows — those stay `unknown` on a complete envelope. Only these two are
// moved, and the count comes from the SAME envelope the verdict comes from, so it can never
// contradict the gaps. A result that carries neither a fetched count nor its own row array still
// records `ok`: the envelope is complete, so the read answered — only its size is unknown, and
// `unknown` is exactly the hole this fixes.
const COVERAGE_COUNT = Object.freeze({
  memda_get_session: (result, coverage) => envelopeCount(coverage)
    ?? (Array.isArray(result.messages) ? result.messages.length : null)
    ?? (Array.isArray(result.records) ? result.records.length : null),
  memda_search_sessions: (result, coverage) => envelopeCount(coverage)
    ?? (Array.isArray(result.results) ? result.results.length : null),
});

/** `coverage.fetched.count` when it is a real number, else `null` (never a guess). */
function envelopeCount(coverage) {
  const count = coverage.fetched ? coverage.fetched.count : null;
  return Number.isFinite(count) ? Number(count) : null;
}

const CLIENT_SET = new Set(CLIENT_VALUES);
const SURFACE_SET = new Set(SURFACE_VALUES);
const OUTCOME_SET = new Set(OUTCOME_VALUES);
const REASON_SET = new Set(REASON_VALUES);

// The known tool vocabulary, captured ONCE from the real registry descriptors. Empty until
// configureToolVocabulary() runs, so an unconfigured process records every tool as
// `unknown_tool` rather than accepting arbitrary names.
const toolNames = new Set();
let vocabularyConfigured = false;

// Client label, or `unknown` for anything outside the closed set.
function normalizeClient(value) {
  return typeof value === 'string' && CLIENT_SET.has(value) ? value : 'unknown';
}

// Surface label, or `unknown` for anything outside the closed set.
function normalizeSurface(value) {
  return typeof value === 'string' && SURFACE_SET.has(value) ? value : 'unknown';
}

// Semantic outcome, or `unknown` for anything outside the closed set.
function normalizeOutcome(value) {
  return typeof value === 'string' && OUTCOME_SET.has(value) ? value : 'unknown';
}

// Semantic reason: null/undefined/'' mean "no reason"; a recognised code is kept verbatim;
// everything else (arbitrary text, numbers, objects, arrays) becomes `other`. There is no
// raw passthrough, so provider error text can never reach a database key.
function normalizeReason(value) {
  if (value === null || value === undefined || value === '') return '';
  return typeof value === 'string' && REASON_SET.has(value) ? value : 'other';
}

// A registered tool name is kept; every other value collapses to one `unknown_tool` key.
function normalizeTool(value) {
  return typeof value === 'string' && toolNames.has(value) ? value : UNKNOWN_TOOL;
}

// Register the known tool vocabulary from real registry descriptors. Called by the ROOT
// contract (mcp-contract.js) around its own `buildMcpToolRegistry(...)` expression, so the
// names are the served surface and never caller input.
//
// Reads the names into the closed Set exactly ONCE (whichever call configures first wins,
// so load order cannot widen it) and returns the ORIGINAL array unchanged, so `MCP_TOOLS`
// keeps its identity, order and content.
function configureToolVocabulary(tools) {
  if (!vocabularyConfigured && Array.isArray(tools)) {
    for (const descriptor of tools) {
      const name = descriptor && descriptor.name;
      if (typeof name === 'string' && name) toolNames.add(name);
    }
    vocabularyConfigured = true;
  }
  return tools;
}

// Derive the semantic outcome/reason of one completed tool call from trusted RESULT SHAPE
// only -- never from prompt text, tool arguments or nested payloads.
//
// Precedence:
//   unknownTool                                -> error/unknown_tool
//   thrown                                     -> error/exception
//   isError (argument) or result.isError true  -> error/tool_error
//   exact recognised top-level result.status   -> that outcome + normalizeReason(result.reason)
//   a `coverage` object -> degraded/ok/empty per the coverage fallback below
//   anything else (missing/unrecognised status, an untyped `ok:false`) -> unknown
//
// The read tools (search_memories,
// memda_lookup_context, entity_search, knowledge_query, knowledge_timeline, ...) declare no top-level
// `status` at all — they return `{<rows>, coverage}` — which is why those calls were recorded
// `unknown`. The FALLBACK below reads only the already-attached coverage envelope
// (lib/linked-coverage-derive.js runs before this call) and the per-tool row count: a coverage that
// is NOT complete is a degraded answer whose reason is the FIRST gap code, and a complete coverage
// with a known count of zero rows is an EMPTY answer (a short page, an empty result or an unavailable
// source is never assumed complete), a positive count is `ok`. A recognised top-level status keeps
// PRIORITY over all of it, and anything unmeasurable stays `unknown`.
function observeToolResult(result, { thrown = false, isError = false, unknownTool = false, tool = null } = {}) {
  if (unknownTool) return { outcome: 'error', reason: 'unknown_tool' };
  if (thrown) return { outcome: 'error', reason: 'exception' };
  const object = result !== null && typeof result === 'object' ? result : null;
  if (isError === true || (object !== null && object.isError === true)) {
    return { outcome: 'error', reason: 'tool_error' };
  }
  const status = object === null ? undefined : object.status;
  const rawReason = object === null ? undefined : object.reason;
  if (typeof status === 'string' && Object.prototype.hasOwnProperty.call(STATUS_OUTCOMES, status)) {
    return { outcome: STATUS_OUTCOMES[status], reason: normalizeReason(rawReason) };
  }
  const fromCoverage = coverageOutcome(object, tool);
  if (fromCoverage !== null) return fromCoverage;
  return { outcome: 'unknown', reason: normalizeReason(rawReason) };
}

// The coverage fallback: a verdict from the coverage envelope alone, or `null` when the envelope
// does not say (no coverage object, or a complete one whose rows this tool's counter cannot measure).
function coverageOutcome(object, tool) {
  const coverage = object === null ? null : object.coverage;
  if (coverage === null || typeof coverage !== 'object' || Array.isArray(coverage)) return null;
  if (coverage.complete === false) {
    // Complete === (gaps.length === 0), so an incomplete answer names its first gap. A malformed
    // gap (or none at all) is not invented into a reason: it normalizes to ''.
    const gaps = Array.isArray(coverage.gaps) ? coverage.gaps : [];
    const first = gaps[0];
    return { outcome: 'degraded', reason: normalizeReason(first && typeof first === 'object' ? first.code : undefined) };
  }
  const counter = Object.prototype.hasOwnProperty.call(RESULT_COUNT, tool) ? RESULT_COUNT[tool] : null;
  // The second counter — the count the envelope itself carries — for the two
  // tools whose rows are not a top-level array (see COVERAGE_COUNT). Any OTHER tool with no counter
  // still returns null here and stays `unknown`.
  const envelopeCounter = counter === null && Object.prototype.hasOwnProperty.call(COVERAGE_COUNT, tool) ? COVERAGE_COUNT[tool] : null;
  const count = typeof counter === 'function' ? counter(object)
    : (typeof envelopeCounter === 'function' ? envelopeCounter(object, coverage) : null);
  if (count === 0) return { outcome: 'empty', reason: '' };
  if (typeof count === 'number' && count > 0) return { outcome: 'ok', reason: '' };
  if (envelopeCounter !== null) return { outcome: 'ok', reason: '' };
  return null;
}

module.exports = {
  CLIENT_VALUES,
  OUTCOME_VALUES,
  REASON_VALUES,
  RESULT_COUNT,
  SURFACE_VALUES,
  UNKNOWN_TOOL,
  configureToolVocabulary,
  normalizeClient,
  normalizeOutcome,
  normalizeReason,
  normalizeSurface,
  normalizeTool,
  observeToolResult,
};
