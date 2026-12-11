'use strict';
const S = require('../state');



// Null-safe coercion helpers. Columns with a SQL DEFAULT get their default here so
// a caller that omits an optional field never binds `undefined` (better-sqlite3
// would bind NULL, and a NOT NULL column would then reject an otherwise fine row).
function textOrNull(value) {
  return value == null ? null : value;
}
function textOrEmpty(value) {
  return value == null ? '' : value;
}

// A `usage_reread_prior.fact_key`: the JSON array of a fact's primary-key values, in primary-key
// column order. Every key is written by this module, so a value that cannot be read is a
// corrupted or future-format row and names no fact.
function parseFactKey(raw) {
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    return null; // expected: an unreadable snapshot key names no fact, so the row is ignored
  }
}

function callParams(call, fileId) {
  // A row that already declares its own identity ambiguous carries no cost, whatever the caller
  // supplied: the INSERT path has no stored row to compare against, so the rule has to hold here
  // too (the UPDATE path re-checks the stored flag and the two snapshots' model/request ids).
  const conflicted = call.identity_conflict == null ? 0 : call.identity_conflict;
  return {
    call_key: call.call_key,
    provider: call.provider,
    session_id: call.session_id,
    agent_id: textOrEmpty(call.agent_id),
    prompt_id: textOrNull(call.prompt_id),
    ts: call.ts,
    model: textOrNull(call.model),
    request_id: textOrNull(call.request_id),
    identity_conflict: conflicted,
    input: call.input,
    output: call.output,
    cache_read: call.cache_read,
    cache_write_5m: call.cache_write_5m,
    cache_write_1h: call.cache_write_1h,
    reasoning: call.reasoning == null ? 0 : call.reasoning,
    output_final: call.output_final,
    basis: call.basis == null ? 'record' : call.basis,
    cost_micros: conflicted ? null : (call.cost_micros == null ? null : call.cost_micros),
    price_version: textOrNull(call.price_version),
    source_file_id: fileId,
    line_offset: call.line_offset,
  };
}

function promptParams(prompt, fileId) {
  return {
    session_id: prompt.session_id,
    prompt_id: prompt.prompt_id,
    ts: prompt.ts,
    preview: textOrNull(prompt.preview),
    provider_message_digest: textOrNull(prompt.provider_message_digest),
    source_event_digest: textOrNull(prompt.source_event_digest),
    content_fingerprint: textOrNull(prompt.content_fingerprint),
    // The NATIVE local turn, a separate nullable fact: a prompt's identity is its
    // event digest, and one native turn can hold several human messages.
    native_turn_id: textOrNull(prompt.native_turn_id),
    // A writer that predates the kind column (or a hand-built test row) means "a human
    // prompt": the column default is the honest reading, never a new claim.
    kind: textOrEmpty(prompt.kind) === '' ? 'human' : prompt.kind,
    text: textOrNull(prompt.text),
    text_truncated: prompt.text_truncated == null ? 0 : prompt.text_truncated,
    source_file_id: fileId,
    line_offset: prompt.line_offset == null ? null : prompt.line_offset,
  };
}

function spawnParams(spawn, fileId) {
  return {
    session_id: spawn.session_id,
    tool_use_id: spawn.tool_use_id,
    prompt_id: textOrNull(spawn.prompt_id),
    source_file_id: fileId,
  };
}

// A delegation EDGE: the lead's accepted delegation call, its worker session and
// the generation of that worker it launched. The store stamps the owning file, like a spawn, so
// a source-scoped reset replaces exactly the edges this file wrote.
function delegationParams(edge, fileId) {
  return {
    session_id: edge.session_id,
    call_id: edge.call_id,
    prompt_id: textOrNull(edge.prompt_id),
    worker_ctm_session_id: edge.worker_ctm_session_id,
    generation: edge.generation,
    tool: edge.tool,
    ts: edge.ts,
    source_file_id: fileId,
    line_offset: edge.line_offset,
  };
}

// A delegation ATTEMPT: one `memda_delegate_implementation` /
// `memda_resume_worker` call the lead MADE, whatever its result said, with the arguments the call
// was made with (`arg_key`). The store stamps the owning file, like an edge, so the source-scoped
// reset replaces exactly the attempts this file wrote.
function attemptParams(attempt, fileId) {
  return {
    session_id: attempt.session_id,
    call_id: attempt.call_id,
    prompt_id: textOrNull(attempt.prompt_id),
    tool: attempt.tool,
    arg_key: textOrNull(attempt.arg_key),
    ts: attempt.ts,
    source_file_id: fileId,
    line_offset: attempt.line_offset,
  };
}

// An alias fact: one SOURCE identity a prompt record carried. The store stamps the owning
// file, so a reset can replace exactly this source's aliases.
function aliasParams(alias, fileId) {
  return {
    session_id: alias.session_id,
    prompt_id: alias.prompt_id,
    provider_message_digest: textOrEmpty(alias.provider_message_digest),
    source_file_id: fileId,
    line_offset: alias.line_offset == null ? null : alias.line_offset,
  };
}

function agentParams(agent) {
  return {
    session_id: agent.session_id,
    agent_id: agent.agent_id,
    parent_agent_id: textOrNull(agent.parent_agent_id),
    parent_tool_use_id: textOrNull(agent.parent_tool_use_id),
    agent_type: textOrNull(agent.agent_type),
    description: textOrNull(agent.description),
  };
}

function reportedParams(reported, fileId) {
  return {
    session_id: reported.session_id,
    total_cost_usd: reported.total_cost_usd == null ? null : reported.total_cost_usd,
    model_usage_json: reported.model_usage_json == null ? '{}' : reported.model_usage_json,
    observed_line_offset: reported.observed_line_offset,
    source_file_id: fileId,
  };
}

function checkpointParams(sourcePath, checkpoint) {
  return {
    source_path: sourcePath,
    head_sha256: textOrNull(checkpoint.head_sha256),
    read_offset: checkpoint.read_offset == null ? 0 : checkpoint.read_offset,
    size_seen: checkpoint.size_seen == null ? 0 : checkpoint.size_seen,
    mtime_ms: checkpoint.mtime_ms == null ? 0 : checkpoint.mtime_ms,
    parser_version: checkpoint.parser_version,
    state_json: textOrNull(checkpoint.state_json),
    skipped_lines_delta: checkpoint.skipped_lines_delta == null ? 0 : checkpoint.skipped_lines_delta,
    status: checkpoint.status == null ? 'pending' : checkpoint.status,
    error: textOrNull(checkpoint.error),
    updated_at: Date.now(),
  };
}
exports.textOrNull = textOrNull;
exports.textOrEmpty = textOrEmpty;
exports.parseFactKey = parseFactKey;
exports.callParams = callParams;
exports.promptParams = promptParams;
exports.spawnParams = spawnParams;
exports.delegationParams = delegationParams;
exports.attemptParams = attemptParams;
exports.aliasParams = aliasParams;
exports.agentParams = agentParams;
exports.reportedParams = reportedParams;
exports.checkpointParams = checkpointParams;
