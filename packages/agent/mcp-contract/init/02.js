'use strict';
const S = require('../state');
const pdeepFreeze = require('../parts/01-deep-freeze');
const crypto = require('node:crypto');
// The three
// memda_writing_* tool definitions and their output schemas live in lib/mcp-writing-schemas.js (the
// contract entry is size-frozen), exactly as the un-split entry required them.
// The owner's claim tool definition and its output schema live in the same pure module.
// The routing-rule output schema lives there too.
const { VOICE_PACK_OUTPUT_SCHEMA, VOICE_RECORD_OUTPUT_SCHEMA, VOICE_CHECK_OUTPUT_SCHEMA, WRITING_RULE_OUTPUT_SCHEMA, ROUTING_RULE_OUTPUT_SCHEMA, WRITING_TOOLS, CLAIM_STATE_OUTPUT_SCHEMA, CLAIM_TOOLS } = require('../../lib/mcp-writing-schemas');
// The `memda_fact` definition and output schema live in lib/mcp-fact-schemas.js
// (the contract entry is size-frozen), exactly as the memda_writing_* / memda_claim_state families do.
const { FACT_OUTPUT_SCHEMA, FACT_TOOLS } = require('../../lib/mcp-fact-schemas');
// The ONE shared `force`
// property that every hub_* tool taking `machine` carries. A machine the owner has declared
// unavailable (an active blocking running fact on its availability) refuses the call with
// `subject_declared_unavailable`; `force: true` is the caller's explicit "try anyway". It rides the
// bridge request's own top-level field, exactly like `machine` -- never an op argument: the mapping
// table in memory/hub-bridge-client.js builds `opArgs` field-by-field, so neither can leak into an op.
const HUB_FORCE_PROPERTY = {
  type: 'boolean',
  description: 'Pass true to call this machine even though the owner has declared it unavailable (default false).',
};



S.BASE_MCP_TOOLS = [
  {
    name: 'memda_route_query',
    description: 'Classify whether a user request should use Memda memory/session tools, live source tools, or public web search. Use when unsure before choosing web/search for private, remembered, work, or prior-session context.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The user request or task to route' },
        context: { type: 'string', description: 'Optional nearby conversation context' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memda_lookup_context',
    description: 'One-stop Memda context lookup. Routes the request, then returns the most relevant private memory, entity, and CTM session context when Memda should be used. Use before public web search for ambiguous private/work-context requests.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The user request or task to look up' },
        context: { type: 'string', description: 'Optional nearby conversation context' },
        limit: { type: 'number', description: 'Max memories/session snippets/entities per source (default 5, max 20)' },
        include_memories: { type: 'boolean', description: 'Include Memda memory search results (default true when route needs Memda)' },
        include_sessions: { type: 'boolean', description: 'Include CTM coding-session context (default true for session routes)' },
        include_ctm_operational: { type: 'boolean', description: 'Include CTM operational context such as current phone URLs and Dev Tunnel status (default true for CTM operational routes)' },
        include_entities: { type: 'boolean', description: 'Include knowledge-graph entity matches (default true for people/work routes)' },
        entity_name: { type: 'string', description: 'Optional explicit entity/person/project/tool name to look up' },
        force_memory: { type: 'boolean', description: 'Search Memda memory even when routing says live/public/direct' },
        prefer_db: { type: 'boolean', description: 'Prefer cached CTM DB for session context (default true)' },
        source: { type: 'string', description: 'Optional memory source filter' },
        memory_type: { type: 'string', description: 'Optional memory_type filter' },
        since: { type: 'string', description: 'Optional inclusive ISO timestamp lower bound for memory results' },
        until: { type: 'string', description: 'Optional inclusive ISO timestamp upper bound for memory results' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memda_context_hint',
    description: 'Cheap context-broker preflight. Routes a user request and returns whether the agent must consult Memda, plus compact profile/context that a host can inject before the agent answers.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The user request or prompt to preflight' },
        context: { type: 'string', description: 'Optional nearby conversation/session context' },
        mode: { type: 'string', description: 'preflight, evidence, or full (default preflight)' },
        budget: { type: 'number', description: 'Approximate prompt-context character budget (default 1800, max 8000)' },
        include_profile: { type: 'boolean', description: 'Include compact user profile when useful (default true)' },
        include_lookup: { type: 'boolean', description: 'Gather memory/session/entity evidence when route needs Memda (default true)' },
        force_memory: { type: 'boolean', description: 'Force Memda lookup even if the router is unsure' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memda_user_profile',
    description: 'Return a compact digital-twin profile for the user: preferences, communication style, work patterns, leadership style, evidence pointers, and (aspect personal_facts, on by default) the owner\'s own contact, household and account facts: home/work address, phone, email, employer, spouse, birthday, account ids, with conflicting values shown. Use for style/personality/self-analysis, personalization, and filling forms with the owner\'s details.',
    inputSchema: {
      type: 'object',
      properties: {
        aspects: { type: 'array', items: { type: 'string' }, description: 'Optional aspect filters, e.g. communication_style, work_patterns, preferences' },
        limit: { type: 'number', description: 'Max evidence rows per profile lookup (default 6, max 20)' },
        timeout_ms: { type: 'number', description: 'Optional worker timeout for profile evidence lookup (default 30000)' },
      },
    },
  },
  ...WRITING_TOOLS.map((tool) => ({ ...tool })), // lives in lib/mcp-writing-schemas.js (the contract entry is size-frozen)
  ...CLAIM_TOOLS.map((tool) => ({ ...tool })), // lives in lib/mcp-writing-schemas.js (the contract entry is size-frozen)
  ...FACT_TOOLS.map((tool) => ({ ...tool })), // lives in lib/mcp-fact-schemas.js (the contract entry is size-frozen)
  {
    name: 'memda_postflight_check',
    description: 'Verify after an agent response whether Memda memory should have been used and whether the response appears to have missed required private/user/session context.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Original user request' },
        answer: { type: 'string', description: 'Agent response or final answer to verify' },
        preflight: { type: 'object', description: 'Optional earlier memda_context_hint result' },
        used_memda: { type: 'boolean', description: 'Whether the host knows Memda context/tooling was used' },
        used_tools: { type: 'array', items: { type: 'string' }, description: 'Tool names observed in the agent turn' },
      },
      required: ['query'],
    },
  },
  {
    name: 'search_memories',
    description: "Search Memda's private/user memory across ingested Slack, email, calendar, files, and work context. Use before public web search for remembered context, prior discussions, decisions, preferences, people, projects, tools, or 'do you know' / 'what did we discuss' questions.",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (space-separated terms, all must match)' },
        source: { type: 'string', description: 'Optional source filter, e.g. slack, email, calendar, ctm, memda-diary, codex-jsonl' },
        memory_type: { type: 'string', description: 'Optional memory_type filter, e.g. message, email, agent_diary, coding_session_user_message' },
        since: { type: 'string', description: 'Optional inclusive ISO timestamp lower bound' },
        until: { type: 'string', description: 'Optional inclusive ISO timestamp upper bound' },
        limit: { type: 'number', description: 'Max results to return (default 20, max 200)' },
        timeout_ms: { type: 'number', description: 'Optional worker timeout for memory search (default 30000)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'remember',
    description: 'Store a fact, preference, or piece of knowledge in Memda\'s brain. Uses subject-predicate-object triples (e.g., subject="user", predicate="prefers", object="dark mode").',
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'The entity (e.g., "user", "project-x", "Alice")' },
        predicate: { type: 'string', description: 'The relationship (e.g., "prefers", "uses", "works-on")' },
        object: { type: 'string', description: 'The value (e.g., "dark mode", "TypeScript", "backend team")' },
        category: { type: 'string', enum: ['technical', 'preference', 'relationship', 'work', 'personal', 'world', 'decision'], description: 'Category: technical, preference, relationship, work, personal, world, or decision (default: "work")' },
      },
      required: ['subject', 'predicate', 'object'],
    },
  },
  {
    name: 'list_people',
    description: 'List people that Memda knows about, with their relationships and notes.',
    inputSchema: {
      type: 'object',
      properties: {
        relationship: { type: 'string', description: 'Filter by relationship type (e.g., "colleague", "friend", "manager")' },
        limit: { type: 'number', description: 'Max results (default 50)' },
      },
    },
  },
  {
    name: 'get_brief',
    description: "Get Memda's daily briefing — a summary of recent activity, pending questions, and important items.",
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'ask_memda',
    description: 'Ask Memda a question through the full memory-aware chat pipeline. Use for complex private/work-context questions that need reasoning across stored memories, knowledge, people, projects, and conversation history.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The question to ask Memda' },
        timeout_ms: { type: 'number', description: 'Optional timeout for Memda chat synthesis (default 180000, max 600000)' },
      },
      required: ['question'],
    },
  },
  {
    name: 'entity_search',
    description: 'Search for entities (people, projects, tools, orgs, concepts) in Memda\'s private knowledge graph by name or type. Use for user-context lookups before public web search.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Entity name to search for (fuzzy match supported)' },
        type: { type: 'string', description: 'Filter by type: person, project, tool, org, concept' },
        limit: { type: 'number', description: 'Max results (default 20)' },
      },
    },
  },
  {
    name: 'entity_graph',
    description: 'Explore entity relationships via BFS graph traversal. Returns connected entities and their relationships.',
    inputSchema: {
      type: 'object',
      properties: {
        entity_name: { type: 'string', description: 'Name of the entity to start from' },
        depth: { type: 'number', description: 'BFS traversal depth (default 2, max 4)' },
      },
      required: ['entity_name'],
    },
  },
  {
    name: 'knowledge_timeline',
    description: 'Get the temporal history of a knowledge subject — see how facts changed over time.',
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'The subject to get timeline for' },
        since: { type: 'string', description: 'Only entries valid from this ISO date' },
        until: { type: 'string', description: 'Only entries valid up to this ISO date' },
        limit: { type: 'number', description: 'Max entries, newest first (default 100, max 500)' },
      },
      required: ['subject'],
    },
  },
  {
    name: 'knowledge_query',
    description: 'Query knowledge: free-text query (ranked search, rows carry score and times_confirmed) or exact subject, with temporal (as-of date), category, status filters.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Free-text search over subject/predicate/object; when set, results are ranked by relevance' },
        subject: { type: 'string', description: 'Filter by subject (exact match; ignored when query is set)' },
        category: { type: 'string', description: 'Filter by category' },
        as_of: { type: 'string', description: 'Point-in-time query (ISO date). Returns knowledge valid at that date.' },
        status: { type: 'string', description: 'Filter by status: active, superseded, disputed, retracted (default: active)' },
        limit: { type: 'number', description: 'Max results (default 20, max 100)' },
      },
    },
  },
  {
    name: 'brain_stats',
    description: 'Get detailed statistics about Memda\'s brain: memory counts, entity counts, knowledge counts, embedding coverage, etc.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'memda_memory_status',
    description: 'Get coding-session memory status: brain stats, source adapters, diary count, live capability summary, and operational tool availability.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'memda_live_capabilities',
    description: 'Report read-only status for Memda live source access such as Slack, Gmail/Google Workspace, calendar, iMessage, and macOS app fallbacks. This does not read mail, Slack messages, iMessage history, or calendar events.',
    inputSchema: {
      type: 'object',
      properties: {
        lane: { type: 'string', enum: ['chat', 'coding'], default: 'chat' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memda_ctm_context',
    description: 'Resolve CTM operational and session-memory context for CTM primary, mobile phone URLs, Dev Tunnel, /m/, and related CTM session-memory questions. Use this instead of generic memory for CTM remote-access answers.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The CTM/mobile/session-memory question to resolve' },
        context: { type: 'string', description: 'Optional nearby conversation context' },
        limit: { type: 'number', description: 'Max CTM session-memory snippets to include (default 5, max 10)' },
        force: { type: 'boolean', description: 'Force CTM operational lookup even if the query classifier is unsure' },
        timeout_ms: { type: 'number', description: 'Timeout for CTM API calls (default 6000)' },
        cooldown_ms: { type: 'number', description: 'Cooldown for CTM API retry suppression (default 0 for this exact lookup)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memda_ctm_remote_access_status',
    description: 'Read current CTM setup/network status and summarize active phone access URLs, including Microsoft Dev Tunnel and Tailscale. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'number', description: 'Timeout for the CTM setup/network API call (default 6000)' },
        cooldown_ms: { type: 'number', description: 'Cooldown for CTM API retry suppression (default 0)' },
      },
    },
  },
  {
    name: 'memda_list_sources',
    description: 'List source adapters Memda can ingest, including Claude Code, Codex, Gemini, and Memda JSONL sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        privacy_class: { type: 'string', description: 'Optional adapter default privacy class filter' },
        incremental: { type: 'boolean', description: 'Optional incremental-support filter' },
      },
    },
  },
  {
    name: 'memda_search_sessions',
    description: 'Search coding-session history. Tries cached CTM DB session messages first, then ingested Memda memories/diary entries. Returns deduplicated attributed snippets plus session pointers. With `by: "title"` it searches session titles on every machine in the pool instead (the CTM sidebar search) and answers one row per session with its machine and program.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        limit: { type: 'number', description: 'Max session snippets (default 10, max 50)' }, by: { type: 'string', enum: ['content', 'title'], default: 'content', description: "'title' searches session titles on every machine in the pool (the CTM sidebar search); 'content' searches message text." },
        prefer_db: { type: 'boolean', description: 'Try cached CTM DB tables before Memda memory (default true)' },
        include_memory: { type: 'boolean', description: 'Also search Memda ingested memories and diary entries (default true)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memda_get_session',
    description: 'Retrieve one bounded compact-envelope page of CTM session context by session/source id, by a session link or id from any machine in your pool (hub or box, via the `ref` arg), or parse a bounded JSONL range when adapter_id and uri are provided. Continue with next_cursor; heavyweight provider payloads are never returned from CTM storage.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'CTM session id or agent session id to retrieve from cached DB tables' },
        session_ids: { type: 'array', items: { type: 'string' }, description: 'Several CTM/agent session ids to retrieve together' },
        source_id: { type: 'string', description: 'Stable source/session id to retrieve from memory' },
        ref: { type: 'string', description: 'A session link (…#session=<id>), review=<id>, or id — the session can be on any machine in your pool' },
        adapter_id: { type: 'string', description: 'Optional adapter id for direct JSONL parse' },
        uri: { type: 'string', description: 'Optional JSONL path for direct parse' },
        limit: {
          oneOf: [
            { type: 'number' },
            { type: 'string', enum: ['full', 'all'] },
          ],
          description: 'Compatibility record/turn limit. 0/full/all resolve to a bounded first page plus next_cursor, never a full session.',
        },
        cursor: { type: 'string', description: 'Opaque integrity-checked continuation cursor from a prior page' },
        direction: { type: 'string', enum: ['older', 'newer'], description: 'Range direction (default older/newest-first)' },
        turn_limit: { type: 'number', minimum: 1, maximum: 100, description: 'Maximum complete semantic turns to return (default 20)' },
        byte_limit: { type: 'number', minimum: 1024, maximum: 3145728, description: 'UTF-8 encoded response budget (default 524288; hard maximum 3145728)' },
        deadline_ms: { type: 'number', minimum: 1, maximum: 5000, description: 'Bounded local range-read deadline in milliseconds' },
        projection: { type: 'string', enum: ['envelope'], description: 'Compact renderable envelope projection' },
        format: { type: 'string', description: 'Cached DB output format: messages, markdown, or compact' },
        dedupe: { type: 'boolean', description: 'Deduplicate repeated message content (default true)' },
        prefer_db: { type: 'boolean', description: 'Use cached CTM DB tables before Memda memory fallback (default true)' },
        include_raw: { type: 'boolean', description: 'Request explicit raw hydration from the canonical source; requires payload_byte_limit. CTM SQLite never stores raw provider payloads.' },
        payload_byte_limit: { type: 'number', minimum: 1, maximum: 3145728, description: 'Required explicit UTF-8 byte budget when include_raw=true' },
      },
    },
  },
  {
    name: 'memda_context_pack',
    description: 'Build a deduplicated task-scoped context pack from cached CTM session history. Use before answering or starting a coding task when the user references prior attempts, old bugs, branches, decisions, restarts, or past agent work.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Current user prompt or task description' },
        query: { type: 'string', description: 'Optional explicit search query; defaults to task' },
        session_ids: { type: 'array', items: { type: 'string' }, description: 'Optional CTM/agent session ids to force include' },
        limit: { type: 'number', description: 'Max sessions to include (default 5, max 50)' },
        token_budget: { type: 'number', description: 'Approximate context-pack token budget (default 12000)' },
        mode: { type: 'string', description: 'auto, compact, or full' },
        include_raw: { type: 'boolean', description: 'Request canonical-source payload hydration; requires payload_byte_limit' },
        payload_byte_limit: { type: 'number', minimum: 1, maximum: 3145728, description: 'Required explicit byte budget when include_raw=true' },
      },
    },
  },
  {
    name: 'memda_diary_write',
    description: 'Write an idempotent agent diary entry for a coding session stop, handoff, or compaction boundary.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Agent name or harness' },
        session_id: { type: 'string', description: 'Stable session id' },
        event: { type: 'string', description: 'Diary event, e.g. stop, precompact, handoff' },
        cwd: { type: 'string', description: 'Project working directory' },
        branch: { type: 'string', description: 'Git branch' },
        changed_files: { type: 'array', items: { type: 'string' } },
        commands: { type: 'array', items: { type: 'string' } },
        decisions: { type: 'array', items: { type: 'string' } },
        blockers: { type: 'array', items: { type: 'string' } },
        next_steps: { type: 'array', items: { type: 'string' } },
        summary: { type: 'string', description: 'Short human-readable summary' },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'memda_diary_read',
    description: 'Read recent agent diary entries, optionally filtered by agent or session id.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Optional agent filter' },
        session_id: { type: 'string', description: 'Optional session filter' },
        limit: { type: 'number', description: 'Max entries (default 20, max 100)' },
      },
    },
  },
  {
    name: 'memda_reconnect',
    description: 'Refresh Memda MCP process state after external DB/source updates. Runs a passive checkpoint and reports current health.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  // The four delegated-worker tools. Every one of these is a plain
  // authenticated HTTP call to CTM (packages/agent/memory/ctm-context-client.js) -- no MCP Tasks
  // extension, no WebSocket, no direct import of any CTM module.
  {
    name: 'memda_list_worker_routes',
    description: 'List delegated-worker routes for memda_delegate_implementation: the current default (route, model) from the routed default delegate model of the lead agent (delegate_model_prefs, else the built-in), plus every enabled provider route with its kind, plus `identities` (grouped by maker/family/version/tier). Pass `query` to see how a spoken model phrase would resolve before delegating -- a phrase that names an identity with no healthy route returns route_unavailable with excluded[] reasons and offers[] you may name explicitly (e.g. "glm 5.2 fp8").',
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'number', description: 'Timeout for each underlying CTM API call (default 5000)' },
        query: { type: 'string', description: 'Optional spoken model or route phrase (e.g. "glm 5.2"); when present the result adds `resolution` -- the same fail-closed resolution memda_delegate_implementation would apply.' },
        agent: { type: 'string', enum: ['claude', 'codex', 'dsh'], description: 'Worker CLI the resolution must be servable for (default claude)' },
        harness: { type: 'string', enum: ['claude-code', 'codex-cli', 'dsh-acp'], description: 'Optional CLI harness; selects the effective worker agent for route servability' },
      },
    },
  },
  {
    name: 'memda_delegate_implementation',
    description: 'Delegate a scoped implementation task to a new worker coding session: the worker reads brief_path as its whole task and writes its report to the report_path this tool returns when done. The worker never commits, merges, pushes, deploys, restarts services, or spawns sub-agents -- the lead reviews the diff itself. Call this for AUTHORIZED coding delegation, with a self-contained brief_path and cwd; the lead keeps its own model and account. This ordinary external worker runs independently of the caller\'s native provider, so a native transport limitation never makes it unavailable. route and model are both optional -- Memda fills in whichever is missing (default route/model, a route\'s own default model, or a resolved phrase); a phrase that fails to resolve is reported back, never guessed. With neither route nor model, Memda applies the lead\'s effective delegate pick (the session pick, then the stored per-agent default, then the vendor default): a native pick returns `{ ok, lane: \'native\', model, source, effort }` and launches nothing (the lead spawns its own sub-agent with `model`), a routed pick launches a worker and the result carries `lane: \'routed\'` and `source`. Every success also names its `execution_state`: `resolved_native` means nothing was launched -- spawn your own native helper with the returned model/effort; `worker_started` means a separate worker process already started (with `context_transport: \'brief\'`) -- wait on it and review its report, because a process start is never task completion. A stored pick that no longer resolves returns delegate_pref_unresolvable; a stored default that cannot serve `agent` returns default_route_not_servable, which lists up to 5 routes that can, and nothing is launched. Reading that stored pick needs the CTM parent lookup, so an unavailable lookup (CTM unreachable) is never read as "no pick stored": such a call is refused with `delegate_parent_lookup_unavailable` and `parent_resolution: \'lookup_failed\'` -- restore the CTM connection and retry the same delegation -- instead of silently substituting the default or vendor model, and it lists no routes and launches nothing. A caller whose own id already names the exact stored session row still resolves that row after such a failure (with its launch constraints unknown). A native helper runs on the lead\'s own harness, so a native selection is reported with `native_launch_constraints` -- what the RUNNING lead process was launched with. Its lead harness and its pin are separate facts: `state:\'unknown\'` means applied pin evidence is unavailable (model/effort are not inferred) and still names the lead\'s own `agent` when the resolved live lead reported one, because a native helper always runs on the lead\'s harness; a `routed` launch\'s `model` is only the launch-time configured target snapshot, since that role forces the reserved worker alias instead. When the lead\'s saved pick conflicts with a KNOWN pin, the native answer is refused rather than silently overridden: `native_selection_requires_relaunch` with reason `model_pinned` or `effort_pinned` means relaunch the lead to apply its pick, or name route/model for the ordinary routed worker; `native_delegate_harness_mismatch` means the requested helper harness is not the lead\'s own and only an explicitly routed worker can use a different one. Every refusal launches nothing and substitutes nothing; the routed worker is unaffected by these lead-side pins. A model/route that differs from the stored pick needs the owner\'s exact words (owner_words) or an owner ruling naming it, or an unservable pick; otherwise the call is refused 409 override_unbased.',
    inputSchema: {
      type: 'object',
      properties: {
        brief_path: { type: 'string', description: 'Absolute path to the brief file, must exist inside cwd' },
        cwd: { type: 'string', description: 'Absolute path to the worktree the worker runs in; must be inside the lead\'s own worktree scope (worker_cwd_outside_lead otherwise)' },
        timeout_ms: { type: 'number', description: 'Timeout for the CTM worker-start request (default 30000)' },
        route: { type: 'string', description: 'Provider row id, or the built-in anthropic-oauth. Omit (with `model` too) to use the lead\'s effective delegate pick -- Memda fills in both route and model before calling CTM, or answers lane "native" with no launch.' },
        model: { type: 'string', description: 'Model id, OR a spoken phrase such as "glm 5.2". Append " on <word>" to pin where it runs: an exact route id ("glm 5.3 on portkey-int-example-modal"), a class ("on portkey" = any Portkey-served route, "on direct" = a vendor-direct route), a connector type ("on modal", "on bedrock", "on vertex"), or tenant words ("on team-test"). The phrase is resolved against the registry for this agent: no match -> model_unknown; several models -> model_ambiguous with candidates; an identity whose every in-scope route is unhealthy -> route_unavailable with excluded[] reasons and offers[] you may name explicitly; an unknown word after "on" -> route_unavailable with reason route_not_found, tried[] and offers[] naming the routes that exist. chosen.reason starts with "pinned" when the qualifier was honoured -- never guessed. Omit both model and route to get the lead\'s effective delegate pick (result `source` is explicit when this field or route is given).' },
        agent: { type: 'string', enum: ['claude', 'codex', 'dsh'], description: 'Worker CLI agent (default claude)' },
        harness: { type: 'string', enum: ['claude-code', 'codex-cli', 'dsh-acp'], description: 'Optional CLI harness alias; must agree with agent when both are supplied' },
        worker_profile: { type: 'string', enum: ['legacy', 'implementation', 'review'], description: 'Worker role profile (default implementation, bounded baseline; review = read-only census/research/review, report only, no workspace writes; legacy remains available for compatibility)' },
        allowed_tools: { type: 'array', items: { type: 'string' }, description: 'Optional explicit allow-list; default is .ctm.json worker.allowedTools, else a conservative built-in list' },
        max_turns: { type: 'number', description: 'Optional base step budget in provider requests (normally omit: CTM resolves the per-model base and renews the lease while the worker progresses)' },
        title: { type: 'string', description: 'Optional session title; default is the brief file\'s basename' },
        // Per the prompt-diet rules:
        // Claude worker only -- named MCP servers to hand the worker (default: none, the
        // prompt diet), and whether to also inherit the parent's user-scope settings.
        mcp_servers: { type: 'array', items: { type: 'string' }, description: 'Claude worker only: names of MCP servers (resolved from the parent\'s effective MCP config) to hand the worker; default is none (the strict-MCP prompt diet). Unknown name is rejected before any token is minted.' },
        // The owner's
        // Chrome (the ctm-chrome door) on the delegated worker. Off by default so the worker prompt
        // diet is unchanged; when on, the worker's grant is DERIVED from the lead's live grant.
        browser: { type: 'boolean', description: 'Give the worker the owner\'s Chrome (ctm-chrome) under a grant derived from yours. Default false.' },
        browser_origins: { type: 'array', items: { type: 'string' }, maxItems: 16, description: 'Origins the worker may act on; must be within your own grant. Default: all of yours.' },
        inherit_user_settings: { type: 'boolean', description: 'Claude worker only: true to also load the parent\'s user-scope Claude settings; default false (project + local settings only)' },
        // Wording correction (a
        // source fact: Codex child_config.rs:119-121 copies the parent's effective reasoning,
        // :205-245 uses the configured per-agent default and returns the inherited value when both
        // overrides are absent, and role overrides run later (:62-74)). An empty native effort
        // means OMIT the per-call override; the CLI's own inheritance/default and any configured
        // role rule decide the value. The description never promises the model default universally.
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'Optional reasoning effort. Omit to use the lead\'s stored pick effort (empty = omit the per-call override, so the CLI\'s own inheritance/default and any configured role rule decide the value). A routed Claude worker gets it as --effort (low|medium|high|xhigh; max is rejected as effort_invalid; a routed Codex worker ignores it); a native result echoes it as `effort` for the lead to pass on its sub-agent: Claude Agent `effort`, Codex spawn_agent `reasoning_effort`.' },
        // The task card the
        // lead fills so the launch carries WHAT the work is, not just which worker runs it. Memda
        // validates it (llm/task-card.js) and forwards it in the explicit body; CTM stores it in
        // launch_json.task and the helper-rules record copies it onto the outcome row. No prompt
        // text and no command text enter the card -- enums, repo-relative paths and a short summary.
        task: {
          type: 'object',
          properties: {
            class: { type: 'string', enum: ['implement', 'test-fix', 'debug', 'explore', 'review', 'census', 'docs', 'measure'] },
            size: { type: 'string', enum: ['S', 'M', 'L'] },
            risk: { type: 'string', enum: ['low', 'high'] },
            files: { type: 'array', items: { type: 'string', maxLength: 512 }, maxItems: 32 },
            summary: { type: 'string', maxLength: 120 },
          },
          required: ['class'],
          additionalProperties: false,
        },
        route_reason: { type: 'string', maxLength: 200, description: 'Only meaningful beside an explicit `route`/`model`: why the lead overrode the stored pick. Logged on the route decision record, never required.' },
        // The owner\'s verbatim
        // words for a call that overrides the stored pick. CTM attests the quote against the owner\'s own
        // rows -- your route_reason, brief and memory are never evidence, and a paraphrase never matches.
        owner_words: { type: 'string', maxLength: 2000, description: 'The owner\'s exact words naming this model/route, when you override the stored pick because the owner asked. Never your own paraphrase.' },
        // A measured routing
        // job identifies the rule this launch is eligible for; ignored unless a measured rule for the
        // same (role, job, condition) is active AND its incumbent matches the pick the ladder would
        // otherwise make, otherwise the ordinary ladder decides.
        routing_job: { type: 'object', additionalProperties: false, required: ['role', 'job', 'condition'], properties: { role: { type: 'string', enum: ['worker', 'reviewer'] }, job: { type: 'string' }, condition: { type: 'string' } }, description: 'Optional measured-routing job: {role:\'worker\'|\'reviewer\', job, condition}. Applies an ACTIVE measured rule for that key only against the incumbent it was measured on; otherwise ignored.' },
      },
      required: ['brief_path', 'cwd'],
    },
  },
  {
    name: 'memda_worker_status',
    description: 'Check a delegated worker\'s status, generation, harness/profile, workspace progress, measured tool activity, advisories, receipt state, and whether it produced an assistant turn. Tool counts are observations only and do not prove tests passed. Returns report_text and final_result as nullable text capped at 64 KB each. A final-result fallback keeps status exited and report_present false. On failed, returns a machine-readable failure reason. `poll_after_ms` is the server\'s recommended wait before the next status call (0 at a terminal state; 30000 when the worker has not completed a provider request yet).',
    inputSchema: {
      type: 'object',
      properties: {
        ctm_session_id: { type: 'string', description: 'The ctm_session_id returned by memda_delegate_implementation' },
        timeout_ms: { type: 'number', description: 'Timeout for the CTM status call (default 30000)' },
        verbose: S.VERBOSE_INPUT, // True = today's full payload; false/absent = the small lead view
      },
      required: ['ctm_session_id'],
    },
  },
  { ...S.WORKER_WAIT_TOOL },
  {
    name: 'memda_resume_worker',
    description: 'Continue an exited delegated worker by starting the same worker identity at the next generation, resuming its existing Claude transcript or Codex thread with a fresh route token. Returns accepted only after the new worker process starts; use after reviewing a diff that needs another pass. Do not use this for an unrelated task.',
    inputSchema: {
      type: 'object',
      properties: {
        ctm_session_id: { type: 'string', description: 'The ctm_session_id returned by memda_delegate_implementation' },
        message: { type: 'string', description: 'The fix-round prompt to send to the worker\'s own session' },
        client_message_id: { type: 'string', description: 'Optional caller-stable kernel-compatible id for timeout-safe resume retries' },
        worker_profile: { type: 'string', enum: ['implementation', 'review'], description: "Must equal the worker's own profile; qualifies a legacy worker for implementation continuation" },
        extra_leases: { type: 'integer', minimum: 1, maximum: 4, description: "Only after a task_lease_ceiling refusal and the user's yes to keeping the helper running: raises this task's ceiling by this many leases (at most 12 in total)." },
        timeout_ms: { type: 'number', description: 'Timeout for the CTM worker-resume call (default 30000)' },
        // The complete
        // file list the worker may edit from this generation on. It REPLACES the current list; a
        // file named only in `message` is not writable.
        owned_paths: {
          type: 'array', items: { type: 'string', minLength: 1, maxLength: 512 }, maxItems: 64,
          description: 'The complete list of files the worker may edit from this generation on, cwd-relative. '
            + 'Replaces the current list; omit to keep it. A file named only in `message` is NOT writable.',
        },
        // The same optional task card as memda_delegate_implementation. A resume
        // may restate the work (the fix round is often a different class); absent, the profile
        // default applies and nothing is invented.
        task: {
          type: 'object',
          properties: {
            class: { type: 'string', enum: ['implement', 'test-fix', 'debug', 'explore', 'review', 'census', 'docs', 'measure'] },
            size: { type: 'string', enum: ['S', 'M', 'L'] },
            risk: { type: 'string', enum: ['low', 'high'] },
            files: { type: 'array', items: { type: 'string', maxLength: 512 }, maxItems: 32 },
            summary: { type: 'string', maxLength: 120 },
          },
          required: ['class'],
          additionalProperties: false,
        },
        route_reason: { type: 'string', maxLength: 200, description: 'Only meaningful beside an explicit `route`/`model`: why the lead overrode the stored pick. Logged on the route decision record, never required.' },
      },
      required: ['ctm_session_id', 'message'],
    },
  },
  {
    name: 'memda_stop_worker',
    description: 'Stop a delegated worker you own. mode after_turn (default) lets the in-flight provider request finish, then refuses the next one and ends the process; mode now ends it immediately (SIGTERM). The transcript and any report stay; the worker can be resumed. Idempotent: a terminal worker answers already_terminal.',
    inputSchema: {
      type: 'object',
      required: ['ctm_session_id'],
      properties: {
        ctm_session_id: { type: 'string' },
        mode: { type: 'string', enum: ['after_turn', 'now'], default: 'after_turn' },
        reason: { type: 'string', maxLength: 512, description: 'Why, for the ledger and the resume prompt' },
        grace_ms: { type: 'integer', minimum: 15000, maximum: 600000, default: 120000, description: 'after_turn only: SIGTERM if still alive after this' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
    },
  },
  // The
  // landing-queue tools. CTM owns the queue (lib/api/landing.js); these read it and submit a
  // branch to it -- an agent never merges or fast-forwards the target itself. `session` defaults to
  // the caller's CTM session id when the stdio proxy supplies one; like the delegate tools
  // it is not a documented public argument -- the proxy injects it, the server accepts it.
  {
    name: 'memda_landing_status',
    description: 'Read the landing (merge) queue CTM manages for a repo: queue depth and order, per-job state/ETA, the conflict radar summary, and this session\'s own position. Read-only. Bounded: the default view lists compact job rows (the caller\'s own view in `mine`); pass job for one job\'s full record.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository path (common dir or a worktree path); defaults to the caller session\'s repo' },
        session: { type: 'string', description: 'CTM session id whose per-session view to include (defaults to the caller\'s session)' },
        job: { type: 'string', description: "One job id: return that job's full record instead of the queue view" },
        limit: { type: 'number', description: 'Compact job rows to include (default 20, max 50)' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
    },
  },
  {
    name: 'memda_landing_submit',
    description: 'Submit the caller session\'s committed branch tip to CTM\'s landing queue and return its job (jobId, position, runner, eta_s) or the queue\'s typed refusal. Use this to integrate finished work; never merge or fast-forward the target branch yourself (when the session owner orders a merge in this session, use memda_landing_owner_merge). Idempotent: a second submit of the same tip returns the existing job. Pass priority (with a reason) to move the job ahead. Pass worktree to submit a branch checked out in ANOTHER worktree of this session\'s own repository.',
    inputSchema: {
      type: 'object',
      // A write tool: closed to exactly the arguments it consumes, so a caller learns its mistake here
      // (and from the tool's own typed `unknown_argument` refusal) instead of having the argument
      // silently dropped and the caller session's own branch queued.
      additionalProperties: false,
      properties: {
        session: { type: 'string', description: 'CTM session id whose worktree to submit (defaults to the caller\'s session)' },
        branch: { type: 'string', description: 'Branch to submit instead of the worktree\'s checked-out branch (the tip of that ref in the caller worktree\'s repository)' },
        worktree: { type: 'string', description: 'Absolute path of ANOTHER worktree of the caller session\'s repository to submit from (its checked-out branch and tip; combine with branch to name a ref there). CTM refuses a path outside this session\'s repository.' },
        cwd: { type: 'string', description: 'Alias for worktree (kept for callers that name the directory cwd).' },
        priority: {
          type: 'string',
          enum: ['normal', 'high', 'urgent'],
          description: 'Queue priority. high = run next after the current gate; urgent = also stop a running lower-priority gate (only for a fix the target branch needs to go green). Re-submitting the same tip with a priority re-prioritizes the existing job.',
        },
        reason: {
          type: 'string',
          description: 'Required for high and urgent; shown in land status and recorded in the job audit trail.',
        },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
    },
  },
  {
    name: 'memda_landing_wait',
    description: 'Wait for one landing job to reach a terminal state (landed, failed, blocked, canceled, parked_conflict) by polling CTM\'s status route every 5 s (first poll immediate). A parked_conflict is terminal — the job left the queue and a human has to act — so the wait wakes on it. A handed-off job (forwarded/forwarding) is NOT terminal: its outcome lives on the integrator, so the wait keeps polling until that box reports one. Returns { job, woke_on: "terminal"|"timeout" }. Read-only; never a tight loop.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'The landing job id returned by memda_landing_submit' },
        session: { type: 'string', description: 'CTM session id (defaults to the caller\'s session)' },
        repo: { type: 'string', description: 'Repository path to poll (defaults to the caller session\'s repo)' },
        timeout_ms: { type: 'number', maximum: 540000, description: 'Maximum wait in milliseconds (default and maximum 540000)' },
      },
      required: ['jobId'],
    },
  },
  {
    name: 'memda_landing_conflicts',
    description: 'Report the conflict radar for a repo: pairwise overlap between live branches (pairs), plus this session\'s own overlapping sessions. Derived from one landing-status call. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Repository path (common dir or a worktree path); defaults to the caller session\'s repo' },
        session: { type: 'string', description: 'CTM session id whose overlaps to include (defaults to the caller\'s session)' },
        timeout_ms: { type: 'number', description: 'CTM call timeout (default 30000)' },
      },
    },
  },
  ...S.PROGRAM_GRANT_TOOLS.TOOLS.map((tool) => ({ ...tool })), ...S.PROGRAM_TOOLS.TOOLS.map((tool) => ({ ...tool })), ...S.SESSION_ASK_TOOLS.TOOLS.map((tool) => ({ ...tool })), ...S.OWNER_QUESTION_TOOLS.TOOLS.map((tool) => ({ ...tool })), // copies: buildMcpToolRegistry deep-freezes
  ...S.AGENT_MEMORY_TOOLS.TOOLS.map((tool) => ({ ...tool })), ...S.LANDING_TOOLS.TOOLS.map((tool) => ({ ...tool })), ...S.GITHUB_MCP_TOOLS.TOOLS.map((tool) => ({ ...tool })), ...S.OWNER_PRESENCE_TOOLS.TOOLS.map((tool) => ({ ...tool })), ...S.POOL_REPLICAS_TOOLS.TOOLS.map((tool) => ({ ...tool })), // memda_memory_recall/read/record; memda_landing_owner_merge; memda_github_accounts/read/search; memda_owner_presence; memda_pool_replicas (buildMcpToolRegistry deep-freezes)
  {
    // The one tool whose
    // subject lives on ANOTHER machine. Every hub_* tool is HIDDEN from tools/list only for a session
    // that is provably not a box session (
    // see memory/hub-bridge-client.js isBoxSession and mcp-contract.js's `hideTools` option).
    name: 'hub_session_read',
    // `machine` is not hub-only any more — this op is relayed to ANY pool member — so the
    // description says so, instead of leaving a box agent to conclude a sibling is unreachable.
    // Reached
    // DIRECTLY (the member's own LAN address or relay) with the hub as the fallback, not hub-only.
    // No machine is named as the owner's; a localhost link points at whichever machine's browser showed it.
    description: 'Read a CTM session on another pool machine (machine=<name>). A localhost:3456 link points at the machine whose browser showed it; to learn where the owner is, call memda_owner_presence.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'The session to read: a hub URL containing #session=<id>, a review=<id> reference, or a bare session id' },
        query: { type: 'string', description: 'Optional case-insensitive substring filter over the message text' },
        max_messages: { type: 'number', description: 'Maximum messages to return, newest last (default 40, hard max 200)' },
        machine: { type: 'string', description: 'Target machine (instance id, display name, relay name or \'coordinator\'). Default: the hub that created this session; pass it to choose another connected machine.' },
        force: HUB_FORCE_PROPERTY,
      },
      required: ['ref'],
    },
  },
  {
    // Read ONE file
    // on another pool machine — the machine `machine` names — as that machine's user.
    // Makes the text tell the truth:
    // it names the target machine, says a hub session must pass `machine`, and rejects ssh.
    // The shared
    // relay `machine` text on the five host tools now reads direct-first, hub-as-fallback.
    name: 'hub_read_file',
    description: 'Read a file on another pool machine, as that machine\'s user. '
      + 'The file is read on the machine `machine` names (an instance id or display name). '
      + 'A box session defaults to the hub that created it; a session on a hub must pass machine. '
      + 'Use this instead of ssh -- never ssh to a pool member. '
      + 'The first use may need the user to approve \'read\' for this session in the CTM session toolbar, then retry once.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path of the file to read (required)' },
        offset: { type: 'number', description: 'First line to return, 0-based (default 0)' },
        limit: { type: 'number', description: 'Maximum lines to return (default 2000, hard max 2000)' },
        machine: { type: 'string', description: 'Which machine runs this. Required on a hub session (a machine with no hub of its own that dials pool members): name any pool member (instance id, display name, relay name or \'coordinator\', as listed in the Machine context line). Default on a box session: the hub that created it. A member that is not your hub is reached directly (its LAN address or relay) and through the hub only as a fallback; the command runs ON that member as that member\'s user. Use this instead of ssh -- never ssh to a pool member.' },
        force: HUB_FORCE_PROPERTY,
      },
      required: ['path'],
    },
  },
  {
    // One directory listing on another pool machine (the machine `machine` names). Same
    // tier and same hiding as the read; the text rules apply verbatim.
    name: 'hub_list',
    description: 'List a directory on another pool machine, as that machine\'s user. '
      + 'The listing is read on the machine `machine` names (an instance id or display name). '
      + 'A box session defaults to the hub that created it; a session on a hub must pass machine. '
      + 'Use this instead of ssh -- never ssh to a pool member. '
      + 'The first use may need the user to approve \'read\' for this session in the CTM session toolbar, then retry once.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path of the directory to list (required)' },
        glob: { type: 'string', description: 'Optional simple name filter: * and ? only, matched against the entry name' },
        machine: { type: 'string', description: 'Which machine runs this. Required on a hub session (a machine with no hub of its own that dials pool members): name any pool member (instance id, display name, relay name or \'coordinator\', as listed in the Machine context line). Default on a box session: the hub that created it. A member that is not your hub is reached directly (its LAN address or relay) and through the hub only as a fallback; the command runs ON that member as that member\'s user. Use this instead of ssh -- never ssh to a pool member.' },
        force: HUB_FORCE_PROPERTY,
      },
      required: ['path'],
    },
  },
  {
    // Run a command on another pool machine (the machine `machine` names) as that
    // machine's user. Annotations are DESTRUCTIVE — a command can write — and CTM gates it behind the
    // user's own `exec` grant.
    name: 'hub_exec',
    description: 'Run a shell command on another pool machine, as that machine\'s user. '
      + 'DESTRUCTIVE: it can modify that machine. '
      + 'The command runs on the machine `machine` names (an instance id or display name), in that machine\'s own shell: sh on macOS/Linux, PowerShell on Windows. '
      + 'A box session defaults to the hub that created it; a session on a hub must pass machine. '
      + 'Use this instead of ssh -- never ssh to a pool member. '
      + 'The first use needs the user to approve \'exec\' for this session in the CTM session toolbar, then retry once.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The command line to run (required; executed by the target machine\'s shell — sh on macOS/Linux, PowerShell on Windows)' },
        cwd: { type: 'string', description: 'Absolute working directory on the machine `machine` names (default: that user\'s home)' },
        timeout_ms: { type: 'number', description: 'Kill the command after this many milliseconds (default 30000, hard max 120000)' },
        machine: { type: 'string', description: 'Which machine runs this. Required on a hub session (a machine with no hub of its own that dials pool members): name any pool member (instance id, display name, relay name or \'coordinator\', as listed in the Machine context line). Default on a box session: the hub that created it. A member that is not your hub is reached directly (its LAN address or relay) and through the hub only as a fallback; the command runs ON that member as that member\'s user. Use this instead of ssh -- never ssh to a pool member.' },
        force: HUB_FORCE_PROPERTY,
      },
      required: ['command'],
    },
  },
  {
    // Read another pool machine's repo heads and CTM build over the TYPED, read-tier op
    // `machine.state` — no exec grant, no caller-supplied command or ref. Read-only hints, like
    // `hub_read_file`; `machine` behaves exactly as it does on the other relayable tools.
    //
    // The SAME tool also reaches the typed `machine.diagnostics` read via
    // `include: ['diagnostics']` — one schema field instead of a new core tool (a new tool costs eight
    // registration points) — so debugging another machine is a read, never an improvised `hub_exec
    // curl` against its status APIs.
    name: 'hub_machine_state',
    description: 'Read another pool machine\'s repo heads (main, origin/main, ahead/behind, dirty) and its CTM build. '
      + 'Read-only; no exec grant needed. machine=<name> as in the Machine context line; omit for the machine this session\'s hub link names (see Machine context); for the owner\'s location call memda_owner_presence. '
      + 'Add include: ["diagnostics"] for a typed read-only health snapshot of that machine instead: process, population runtime, upload tick, hub-bridge links, machine registry, Memda status. '
      + 'Never ssh to a pool member.',
    inputSchema: {
      type: 'object',
      properties: {
        machine: { type: 'string', description: 'Which machine runs this. Required on a hub session (a machine with no hub of its own that dials pool members): name any pool member (instance id, display name, relay name or \'coordinator\', as listed in the Machine context line). Default on a box session: the hub that created it. A member that is not your hub is reached directly (its LAN address or relay) and through the hub only as a fallback; the command runs ON that member as that member\'s user. Use this instead of ssh -- never ssh to a pool member.' },
        force: HUB_FORCE_PROPERTY,
        include: { type: 'array', items: { type: 'string', enum: ['diagnostics'] }, description: 'Add ["diagnostics"] for a typed read-only health snapshot of that machine: process, population runtime, upload tick, hub-bridge links, machine registry, Memda status. Use it to debug another machine instead of hub_exec curl.' },
      },
      required: [],
    },
  },
  {
    // Hand
    // ONE file to the target machine's CTM inbox over the hub link. DESTRUCTIVE like `hub_exec` — it
    // writes on that machine — and CTM gates it behind the same user `exec` grant. The tool
    // exists so an agent never improvises Taildrop/scp/`hub_exec` heredocs to move a file (the
    // problem this tool exists to prevent).
    name: 'hub_put_file',
    description: 'Copy one file from this machine to the machine `machine` names, as that machine\'s user. '
      + 'DESTRUCTIVE: it writes on that machine. '
      + 'It lands in CTM\'s inbox there (the result gives the absolute path) after a SHA-256 check. '
      + 'Use this to hand files to another machine -- never Taildrop (tailscale file cp), scp, or writing files through hub_exec -- never ssh to a pool member. '
      + 'Source must be under your worktree or /tmp, max 64 MiB. The first use needs the user to approve \'exec\' for this session '
      + 'in the CTM session toolbar, then retry once.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path of the file on this box (required)' },
        name: { type: 'string', description: 'File name to give it on the target (default: the source basename; letters, digits, . _ - only)' },
        overwrite: { type: 'boolean', description: 'Replace an earlier file of the same name from this session (default false)' },
        machine: { type: 'string', description: 'Which machine runs this. Required on a hub session (a machine with no hub of its own that dials pool members): name any pool member (instance id, display name, relay name or \'coordinator\', as listed in the Machine context line). Default on a box session: the hub that created it. A member that is not your hub is reached directly (its LAN address or relay) and through the hub only as a fallback; the command runs ON that member as that member\'s user. Use this instead of ssh -- never ssh to a pool member.' },
        force: HUB_FORCE_PROPERTY,
      },
      required: ['path'],
    },
  },
  {
    // List the tools of one HUB-side browser MCP server (tier `browser`). Hidden with the other
    // hub_* tools when this machine shares a pool with nobody.
    name: 'hub_mcp_list_tools',
    description: 'List the tools of a browser MCP server running on the machine that hosts the owner\'s Chrome (see chromeHost in /api/hub-bridge/status). Use that machine\'s browser. Server \'playwright\' is a separate automation browser (good for localhost pages). Server \'chrome-devtools\' attaches to the user\'s real Chrome, and Chrome asks the user to allow it the first time. Claude leads signed in with claude.ai may prefer native Claude in Chrome if it lists the hub browser. The first use needs the user to approve \'browser\' for this session in the CTM session toolbar, then retry once.',
    inputSchema: {
      type: 'object',
      properties: {
        server: { type: 'string', description: 'Which hub MCP server: \'playwright\' (automation browser) or \'chrome-devtools\' (the user\'s real Chrome)' },
        machine: { type: 'string', description: 'Target machine (instance id, display name, relay name or \'coordinator\'). Default: the hub that created this session; pass it to choose another connected machine.' },
        force: HUB_FORCE_PROPERTY,
      },
      required: ['server'],
    },
  },
  {
    // Call one tool on one HUB-side browser MCP server. DESTRUCTIVE — a tool call can
    // drive and modify a real browser — and CTM gates it behind the user's own `browser` grant.
    name: 'hub_mcp_call',
    description: 'Call a tool on a browser MCP server running on the machine that hosts the owner\'s Chrome (see chromeHost in /api/hub-bridge/status). DESTRUCTIVE: it can drive and modify a real browser. Use that machine\'s browser. Server \'playwright\' is a separate automation browser (good for localhost pages). Server \'chrome-devtools\' attaches to the user\'s real Chrome, and Chrome asks the user to allow it the first time. Claude leads signed in with claude.ai may prefer native Claude in Chrome if it lists the hub browser. The first use needs the user to approve \'browser\' for this session in the CTM session toolbar, then retry once.',
    inputSchema: {
      type: 'object',
      properties: {
        server: { type: 'string', description: 'Which hub MCP server: \'playwright\' (automation browser) or \'chrome-devtools\' (the user\'s real Chrome)' },
        tool: { type: 'string', description: 'The tool name to call on that server (see hub_mcp_list_tools)' },
        arguments: { type: 'object', description: 'Arguments object for the tool, as its inputSchema describes' },
        machine: { type: 'string', description: 'Target machine (instance id, display name, relay name or \'coordinator\'). Default: the hub that created this session; pass it to choose another connected machine.' },
        force: HUB_FORCE_PROPERTY,
      },
      required: ['server', 'tool'],
    },
  },
];

// The memda_writing_* output schemas (declared in lib/mcp-writing-schemas.js),
// read by applyMcpToolMetadata below exactly as the un-split entry's TOOL_OUTPUT_SCHEMAS entries were.
S.TOOL_OUTPUT_SCHEMAS.memda_writing_pack = VOICE_PACK_OUTPUT_SCHEMA; // Owner voice exemplars + rules + band + fact budget
S.TOOL_OUTPUT_SCHEMAS.memda_writing_record = VOICE_RECORD_OUTPUT_SCHEMA; // The voice write door
S.TOOL_OUTPUT_SCHEMAS.memda_writing_check = VOICE_CHECK_OUTPUT_SCHEMA; // The deterministic pre-display check
S.TOOL_OUTPUT_SCHEMAS.memda_writing_rule = WRITING_RULE_OUTPUT_SCHEMA; // State/list/remove a rule about how the owner writes
S.TOOL_OUTPUT_SCHEMAS.memda_routing_rule = ROUTING_RULE_OUTPUT_SCHEMA; // State/list/remove a routing rule

// The memda_claim_state output schema (declared in lib/mcp-writing-schemas.js),
// read by applyMcpToolMetadata below exactly as the memda_writing_* entries above.
S.TOOL_OUTPUT_SCHEMAS.memda_claim_state = CLAIM_STATE_OUTPUT_SCHEMA;

// The memda_fact output schema (declared in lib/mcp-fact-schemas.js), read by
// applyMcpToolMetadata below exactly as the memda_writing_* and memda_claim_state entries above.
S.TOOL_OUTPUT_SCHEMAS.memda_fact = FACT_OUTPUT_SCHEMA;

pdeepFreeze.applyMcpToolMetadata(S.BASE_MCP_TOOLS);
// The registry's Slack/iMessage tools resolve their hints from the same TOOL_ANNOTATIONS
// table; a plugin tool carries the annotation its plugin declared, so the gate covers core tools.
S._pluginTools = require('../../lib/plugin-search-fanout').pluginMcpTools({ annotations: { read_only: S.READ_ONLY_TOOL_ANNOTATION, idempotent_write: S.IDEMPOTENT_WRITE_TOOL_ANNOTATION } });
S.MCP_TOOLS = require('../../lib/mcp-usage-observation').configureToolVocabulary(S.buildMcpToolRegistry({ baseTools: S.BASE_MCP_TOOLS, annotationsFor: S.toolAnnotationsFor, pluginTools: S._pluginTools }));

pdeepFreeze.deepFreeze(S.MCP_RESOURCES);
pdeepFreeze.deepFreeze(S.MCP_RESOURCE_TEMPLATES);
pdeepFreeze.deepFreeze(S.MCP_PROMPTS);

S.CONTRACT_HASH = crypto.createHash('sha256').update(JSON.stringify(pdeepFreeze.stableValue({
  protocolVersions: S.SUPPORTED_PROTOCOL_VERSIONS,
  capabilities: S.CAPABILITIES,
  serverInfo: S.SERVER_INFO,
  tools: S.MCP_TOOLS, // Includes installed MCP-exposed plugin tools, so this hash varies with them
  resources: S.MCP_RESOURCES,
  resourceTemplates: S.MCP_RESOURCE_TEMPLATES,
  prompts: S.MCP_PROMPTS,
  // The shared initialize guidance is part of the fingerprint, so a
  // drift in what every transport tells a client is a visible contract change.
  instructions: S.SERVER_INSTRUCTIONS,
}))).digest('hex').slice(0, 16);

S.CONTROL_METHODS = Object.freeze([
  'initialize',
  'ping',
  'tools/list',
  'resources/list',
  'resources/templates/list',
  'prompts/list',
]);
S.CONTROL_METHOD_SET = new Set(S.CONTROL_METHODS);

S.__module.exports = {
  CAPABILITIES: S.CAPABILITIES,
  CONTRACT_HASH: S.CONTRACT_HASH,
  CONTROL_METHODS: S.CONTROL_METHODS,
  TOOL_ANNOTATIONS: S.TOOL_ANNOTATIONS,
  applyMcpToolMetadata: pdeepFreeze.applyMcpToolMetadata,
  MCP_PROMPTS: S.MCP_PROMPTS,
  MCP_RESOURCES: S.MCP_RESOURCES,
  MCP_RESOURCE_TEMPLATES: S.MCP_RESOURCE_TEMPLATES,
  MCP_TOOLS: S.MCP_TOOLS,
  PROTOCOL_VERSION: S.PROTOCOL_VERSION,
  SERVER_INFO: S.SERVER_INFO,
  SERVER_INSTRUCTIONS: S.SERVER_INSTRUCTIONS,
  SUPPORTED_PROTOCOL_VERSIONS: S.SUPPORTED_PROTOCOL_VERSIONS,
  handleControlMessage: pdeepFreeze.handleControlMessage,
  mcpError: S.mcpError,
  mcpResponse: S.mcpResponse,
  selectProtocolVersion: S.selectProtocolVersion,
  toolAnnotationsFor: S.toolAnnotationsFor, // re-exported from ./mcp-tool-annotations (the single authority)
  ROUTE_THROTTLED_ERROR_SCHEMA: S.ROUTE_THROTTLED_ERROR_SCHEMA,
  DEFAULT_ROUTE_NOT_SERVABLE_ERROR_SCHEMA: S.DEFAULT_ROUTE_NOT_SERVABLE_ERROR_SCHEMA,
};