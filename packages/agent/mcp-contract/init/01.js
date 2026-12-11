'use strict';
const S = require('../state');




{ const __split_t = require('../../mcp-protocol-contract'); S.CAPABILITIES = __split_t.CAPABILITIES; S.PROTOCOL_VERSION = __split_t.PROTOCOL_VERSION; S.SERVER_INFO = __split_t.SERVER_INFO; S.SERVER_INSTRUCTIONS = __split_t.SERVER_INSTRUCTIONS; S.SUPPORTED_PROTOCOL_VERSIONS = __split_t.SUPPORTED_PROTOCOL_VERSIONS; S.handleProtocolMessage = __split_t.handleProtocolMessage; S.mcpError = __split_t.mcpError; S.mcpResponse = __split_t.mcpResponse; S.selectProtocolVersion = __split_t.selectProtocolVersion; }
{ const __split_t = require('../../mcp-tool-registry'); S.buildMcpToolRegistry = __split_t.buildMcpToolRegistry; }
S.PROGRAM_GRANT_TOOLS = require('../../lib/program-grant-tools'); S.PROGRAM_TOOLS = require('../../lib/program-tools'); S.SESSION_ASK_TOOLS = require('../../lib/session-ask-tools'); S.OWNER_QUESTION_TOOLS = require('../../lib/owner-question-tools'); // the program-family, session-ask and owner-question tools declared there
// The three simple memory tools;
// the landing family incl. memda_landing_owner_merge; the three
// read-only GitHub tools. All declared in lib/ (dispatched in mcp-server.js; this file is size-frozen).
S.AGENT_MEMORY_TOOLS = require('../../lib/agent-memory-tools'); S.LANDING_TOOLS = require('../../lib/landing-mcp-tools'); S.GITHUB_MCP_TOOLS = require('../../lib/github-mcp-tools'); S.OWNER_PRESENCE_TOOLS = require('../../lib/owner-presence-mcp-tools'); S.POOL_REPLICAS_TOOLS = require('../../lib/pool-replicas-mcp-tools'); // memda_owner_presence and memda_pool_replicas (declared in lib/, dispatched in mcp-server.js; this file is size-frozen)
{ const __split_t = require('../../lib/linked-coverage'); S.withCoverageSchema = __split_t.withCoverageSchema; S.LINKED_SOURCE_READ_TOOLS = __split_t.LINKED_SOURCE_READ_TOOLS; S.COVERAGE_PENDING = __split_t.COVERAGE_PENDING; } // An adopted reader's success outputSchema declares `coverage`
{ const __split_t = require('../../llm/worker-delegate-error-schemas'); S.ROUTE_THROTTLED_ERROR_SCHEMA = __split_t.ROUTE_THROTTLED_ERROR_SCHEMA; S.DEFAULT_ROUTE_NOT_SERVABLE_ERROR_SCHEMA = __split_t.DEFAULT_ROUTE_NOT_SERVABLE_ERROR_SCHEMA; }
{ const __split_t = require('../../mcp-worker-schemas'); S.LANDING_WAIT_OUTPUT_SCHEMA = __split_t.LANDING_WAIT_OUTPUT_SCHEMA; S.LIST_WORKER_ROUTES_OUTPUT_SCHEMA = __split_t.LIST_WORKER_ROUTES_OUTPUT_SCHEMA; S.DELEGATE_IMPLEMENTATION_OUTPUT_SCHEMA = __split_t.DELEGATE_IMPLEMENTATION_OUTPUT_SCHEMA; S.WORKER_STATUS_OUTPUT_SCHEMA = __split_t.WORKER_STATUS_OUTPUT_SCHEMA; S.WORKER_LEAD_VIEW_OUTPUT_SCHEMA = __split_t.WORKER_LEAD_VIEW_OUTPUT_SCHEMA; S.WORKER_READ_TOOLS_OUTPUT_SCHEMA = __split_t.WORKER_READ_TOOLS_OUTPUT_SCHEMA; S.VERBOSE_INPUT = __split_t.VERBOSE_INPUT; S.RESUME_WORKER_OUTPUT_SCHEMA = __split_t.RESUME_WORKER_OUTPUT_SCHEMA; S.WORKER_STOP_OUTPUT_SCHEMA = __split_t.WORKER_STOP_OUTPUT_SCHEMA; S.WORKER_WAIT_OUTPUT_SCHEMA = __split_t.WORKER_WAIT_OUTPUT_SCHEMA; S.WORKER_WAIT_TOOL = __split_t.WORKER_WAIT_TOOL; }
// The annotation table moved to a
// pure-data module so a first-party consumer can require it without the tool registry/plugin relay.
{ const __split_t = require('../../lib/mcp-writing-schemas'); S.VOICE_PACK_OUTPUT_SCHEMA = __split_t.VOICE_PACK_OUTPUT_SCHEMA; S.VOICE_RECORD_OUTPUT_SCHEMA = __split_t.VOICE_RECORD_OUTPUT_SCHEMA; S.VOICE_CHECK_OUTPUT_SCHEMA = __split_t.VOICE_CHECK_OUTPUT_SCHEMA; S.WRITING_RULE_OUTPUT_SCHEMA = __split_t.WRITING_RULE_OUTPUT_SCHEMA; S.ROUTING_RULE_OUTPUT_SCHEMA = __split_t.ROUTING_RULE_OUTPUT_SCHEMA; S.WRITING_TOOLS = __split_t.WRITING_TOOLS; }
// The owner's claim tool, declared in the same pure module as the
// memda_writing_* family for the same reason (this file is size-frozen).
{ const __split_t = require('../../lib/mcp-writing-schemas'); S.CLAIM_STATE_OUTPUT_SCHEMA = __split_t.CLAIM_STATE_OUTPUT_SCHEMA; S.CLAIM_TOOLS = __split_t.CLAIM_TOOLS; }
// The `memda_fact` tool definition and its output schema, declared in their
// own pure module for the same reason (this file is size-frozen). The handler lives in
// memory/fact-tool.js and is reached exactly as memda_claim_state's is.
{ const __split_t = require('../../lib/mcp-fact-schemas'); S.FACT_OUTPUT_SCHEMA = __split_t.FACT_OUTPUT_SCHEMA; S.FACT_TOOLS = __split_t.FACT_TOOLS; }
{ const __split_t = require('../../mcp-tool-annotations'); S.ADDITIVE_WRITE_TOOL_ANNOTATION = __split_t.ADDITIVE_WRITE_TOOL_ANNOTATION; S.IDEMPOTENT_WRITE_TOOL_ANNOTATION = __split_t.IDEMPOTENT_WRITE_TOOL_ANNOTATION; S.READ_ONLY_TOOL_ANNOTATION = __split_t.READ_ONLY_TOOL_ANNOTATION; S.TOOL_ANNOTATIONS = __split_t.TOOL_ANNOTATIONS; S.toolAnnotationsFor = __split_t.toolAnnotationsFor; }

S.MCP_RESOURCES = [
  {
    uri: 'memda://status/session-memory',
    name: 'Memda session memory status',
    description: 'Operational status for Memda brain memory and CTM cached session-context access.',
    mimeType: 'application/json',
  },
  {
    uri: 'memda://profile/compact',
    name: 'Memda compact user profile',
    description: 'Compact digital-twin profile: stable preferences, communication style, work patterns, and evidence pointers.',
    mimeType: 'application/json',
  },
];

S.MCP_RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'memda-session://ctm/{session_id}/full',
    name: 'CTM session bounded context page',
    description: 'Compatibility URI for the first bounded compact-envelope page. Continue through memda_get_session next_cursor; this never returns an unbounded full session.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'memda-session://ctm/{session_id}/compact',
    name: 'CTM session compact context',
    description: 'Prompt-friendly markdown view of cached CTM session context.',
    mimeType: 'text/markdown',
  },
  {
    uriTemplate: 'memda-context://task/{query}',
    name: 'Task-scoped CTM context pack',
    description: 'Search cached CTM sessions for a task prompt and return a deduplicated context pack.',
    mimeType: 'text/markdown',
  },
];

S.MCP_PROMPTS = [
  {
    name: 'memda_memory_routing',
    title: 'Memda Memory Routing Policy',
    description: 'Instructions for when to use Memda MCP memory, CTM session context, live tools, or public web search.',
    arguments: [
      { name: 'memda_port', description: 'Optional Memda port used in the instruction text', required: false },
    ],
  },
  {
    name: 'memda_coding_resume',
    title: 'Resume With Memda Session Context',
    description: 'Prompt template for resuming coding work using Memda CTM session memory and diary context.',
    arguments: [
      { name: 'task', description: 'Current coding task or user request', required: false },
      { name: 'session_id', description: 'Optional CTM or agent session id to inspect first', required: false },
    ],
  },
];

S.ANY_OBJECT_SCHEMA = { type: 'object', additionalProperties: true };

S.MEMORY_RESULT_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    source: { type: 'string' },
    source_id: { type: 'string' },
    memory_type: { type: 'string' },
    content: { type: 'string' },
    timestamp: { type: 'string' },
    author: { type: 'string', enum: ['owner', 'owner_instruction', 'other', 'ai', 'derived', 'unknown'], description: 'Typed authorship of this row' },
    ai_assisted: { type: 'boolean', description: 'Owner row whose text overlaps a recent assistant final' },
  },
  additionalProperties: true,
};

S.ROUTE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    route: { type: 'string' },
    should_use_memda: { type: 'boolean' },
    primary_tools: { type: 'array', items: { type: 'string' } },
    secondary_tools: { type: 'array', items: { type: 'string' } },
    avoid_tools: { type: 'array', items: { type: 'string' } },
    avoid_until_memory_miss: { type: 'array', items: { type: 'string' } },
    reason: { type: 'string' },
    matched: { type: 'array', items: S.ANY_OBJECT_SCHEMA },
  },
  required: ['route', 'should_use_memda', 'reason', 'matched'],
  additionalProperties: true,
};

S.SEARCH_MEMORIES_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    results: { type: 'array', items: S.MEMORY_RESULT_SCHEMA },
    filters_applied: S.ANY_OBJECT_SCHEMA,
    vector_search_used: { type: 'boolean' },
  },
  required: ['results', 'filters_applied', 'vector_search_used'],
  additionalProperties: true,
};

S.LOOKUP_CONTEXT_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    route: S.ROUTE_OUTPUT_SCHEMA,
    query: { type: 'string' },
    memory_results: { type: 'array', items: S.MEMORY_RESULT_SCHEMA },
    session_results: { type: 'array', items: S.ANY_OBJECT_SCHEMA },
    entity_results: { type: 'array', items: S.ANY_OBJECT_SCHEMA },
    knowledge: { type: 'array', items: S.ANY_OBJECT_SCHEMA, description: 'Top knowledge facts from searchKnowledge: id, subject, predicate, object, confidence, times_confirmed' },
    context_pack: { anyOf: [S.ANY_OBJECT_SCHEMA, { type: 'null' }] },
    sources: S.ANY_OBJECT_SCHEMA,
  },
  required: ['route', 'query', 'sources'],
  additionalProperties: true,
};

S.CONTEXT_HINT_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    route: S.ROUTE_OUTPUT_SCHEMA,
    confidence: { type: 'string' },
    must_use_memda_before_answer: { type: 'boolean' },
    should_inject_context: { type: 'boolean' },
    recommended_tools: { type: 'array', items: { type: 'string' } },
    skipped_reason: { type: 'string' },
    compact_profile: S.ANY_OBJECT_SCHEMA,
    lookup: { anyOf: [S.LOOKUP_CONTEXT_OUTPUT_SCHEMA, { type: 'null' }] },
    prompt_context: { type: 'string' },
    sources: S.ANY_OBJECT_SCHEMA,
  },
  required: ['route', 'confidence', 'must_use_memda_before_answer', 'should_inject_context', 'recommended_tools', 'sources'],
  additionalProperties: true,
};

S.USER_PROFILE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    owner: { type: 'string' },
    aspects: S.ANY_OBJECT_SCHEMA,
    evidence: { type: 'array', items: S.ANY_OBJECT_SCHEMA },
    updated_at: { type: 'string' },
  },
  required: ['aspects', 'evidence', 'updated_at'],
  additionalProperties: true,
};

S.POSTFLIGHT_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string' },
    missed_memda: { type: 'boolean' },
    should_flag: { type: 'boolean' },
    warnings: { type: 'array', items: { type: 'string' } },
    evidence: S.ANY_OBJECT_SCHEMA,
    recommendation: { type: 'string' },
  },
  required: ['status', 'missed_memda', 'should_flag', 'warnings', 'evidence', 'recommendation'],
  additionalProperties: true,
};


S.TOOL_OUTPUT_SCHEMAS = {
  memda_route_query: S.ROUTE_OUTPUT_SCHEMA,
  memda_lookup_context: S.LOOKUP_CONTEXT_OUTPUT_SCHEMA,
  memda_context_hint: S.CONTEXT_HINT_OUTPUT_SCHEMA,
  memda_user_profile: S.USER_PROFILE_OUTPUT_SCHEMA,
  memda_writing_pack: S.VOICE_PACK_OUTPUT_SCHEMA, // Owner voice exemplars + rules + band + fact budget
  memda_writing_record: S.VOICE_RECORD_OUTPUT_SCHEMA, // The voice write door
  memda_writing_check: S.VOICE_CHECK_OUTPUT_SCHEMA, // The deterministic pre-display check
  memda_writing_rule: S.WRITING_RULE_OUTPUT_SCHEMA, // state/list/remove a rule about how the owner writes
  memda_routing_rule: S.ROUTING_RULE_OUTPUT_SCHEMA, // state/list/remove a routing rule
  memda_claim_state: S.CLAIM_STATE_OUTPUT_SCHEMA, // the owner's claim tool (set/list/remove/confirm/restore)
  memda_fact: S.FACT_OUTPUT_SCHEMA, // the running-fact store tool (set/resolve/list/kinds)
  memda_postflight_check: S.POSTFLIGHT_OUTPUT_SCHEMA,
  search_memories: S.SEARCH_MEMORIES_OUTPUT_SCHEMA,
  remember: {
    type: 'object',
    properties: {
      stored: { type: 'boolean' },
      id: { type: 'string' },
    },
    required: ['stored', 'id'],
    additionalProperties: true,
  },
  memda_memory_status: S.ANY_OBJECT_SCHEMA,
  memda_live_capabilities: S.ANY_OBJECT_SCHEMA,
  memda_ctm_context: S.ANY_OBJECT_SCHEMA,
  memda_ctm_remote_access_status: S.ANY_OBJECT_SCHEMA,
  memda_search_sessions: S.ANY_OBJECT_SCHEMA,
  memda_get_session: S.ANY_OBJECT_SCHEMA,
  memda_context_pack: S.ANY_OBJECT_SCHEMA,
  memda_diary_write: S.ANY_OBJECT_SCHEMA,
  memda_diary_read: S.ANY_OBJECT_SCHEMA,
  memda_list_worker_routes: S.LIST_WORKER_ROUTES_OUTPUT_SCHEMA,
  memda_delegate_implementation: S.DELEGATE_IMPLEMENTATION_OUTPUT_SCHEMA,
  // Both read tools answer with the LEAD VIEW by default, so their declared
  // outputSchema is the union of the lead view and the verbose payload (WORKER_READ_TOOLS_OUTPUT_
  // SCHEMA, required: ['status']). Declaring the lead-view schema ALONE would make a
  // `verbose: true` answer invalid, and the contract tests pin every verbose property here
  // (tests-integration/mcp-contract.test/init/01.js:466-545, init/02.js:214-252).
  memda_worker_status: S.WORKER_READ_TOOLS_OUTPUT_SCHEMA,
  memda_worker_wait: S.WORKER_READ_TOOLS_OUTPUT_SCHEMA,
  memda_resume_worker: S.RESUME_WORKER_OUTPUT_SCHEMA,
  memda_stop_worker: S.WORKER_STOP_OUTPUT_SCHEMA,
  // The landing-queue tools. The status/conflicts bodies are CTM's own read
  // model, so they stay open objects rather than a second, drifting copy of that shape.
  memda_landing_status: S.ANY_OBJECT_SCHEMA,
  memda_landing_submit: S.ANY_OBJECT_SCHEMA,
  memda_landing_conflicts: S.ANY_OBJECT_SCHEMA,
  memda_landing_wait: S.LANDING_WAIT_OUTPUT_SCHEMA, // lives in mcp-worker-schemas.js (this file is size-frozen)
  ...S.PROGRAM_GRANT_TOOLS.OUTPUT_SCHEMAS, ...S.PROGRAM_TOOLS.OUTPUT_SCHEMAS, ...S.SESSION_ASK_TOOLS.OUTPUT_SCHEMAS, ...S.OWNER_QUESTION_TOOLS.OUTPUT_SCHEMAS,
  ...S.AGENT_MEMORY_TOOLS.OUTPUT_SCHEMAS, ...S.LANDING_TOOLS.OUTPUT_SCHEMAS, ...S.GITHUB_MCP_TOOLS.OUTPUT_SCHEMAS, ...S.OWNER_PRESENCE_TOOLS.OUTPUT_SCHEMAS, ...S.POOL_REPLICAS_TOOLS.OUTPUT_SCHEMAS, // the memory + landing family incl. memda_landing_owner_merge + the three read-only GitHub tools + memda_owner_presence + memda_pool_replicas
};