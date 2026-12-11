'use strict';

// The MCP tool annotation table,
// moved verbatim out of mcp-contract.js so a first-party consumer (CTM's approver) can `require`
// just the declarations without pulling in the tool registry or the plugin relay. This module is
// pure data plus one resolver: no I/O, no server, and nothing printed at require time.
// mcp-contract.js re-exports every name here with no behaviour change.

const PROGRAM_GRANT_TOOLS = require('./lib/program-grant-tools'); const PROGRAM_TOOLS = require('./lib/program-tools'); const SESSION_ASK_TOOLS = require('./lib/session-ask-tools'); const OWNER_QUESTION_TOOLS = require('./lib/owner-question-tools'); // the program-family, session-ask and owner-question tool declarations
const AGENT_MEMORY_TOOLS = require('./lib/agent-memory-tools'); const LANDING_TOOLS = require('./lib/landing-mcp-tools'); // the three simple memory tools (declared in lib/, dispatched in mcp-server.js)
const GITHUB_MCP_TOOLS = require('./lib/github-mcp-tools'); // the three read-only GitHub tools (zero requires of its own — safe on this pure-data path)
const OWNER_PRESENCE_TOOLS = require('./lib/owner-presence-mcp-tools'); // memda_owner_presence (zero requires of its own — safe on this pure-data path)
const POOL_REPLICAS_TOOLS = require('./lib/pool-replicas-mcp-tools'); // memda_pool_replicas (zero requires of its own — safe on this pure-data path)

const READ_ONLY_TOOL_ANNOTATION = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

// The Slack read tools reach a live remote API, so they are the one
// read-only/open-world shape. Every other read-only tool is closed-world.
const READ_ONLY_OPEN_WORLD_TOOL_ANNOTATION = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
});

const ADDITIVE_WRITE_TOOL_ANNOTATION = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

const IDEMPOTENT_WRITE_TOOL_ANNOTATION = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

// `hub_exec` runs an
// arbitrary command on the hub Mac as the hub user, so nothing but the user's own grant bounds its
// effect. Destructive and non-idempotent; closed-world (the command runs on a machine in this pool,
// not against an open third-party service).
const DESTRUCTIVE_TOOL_ANNOTATION = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
});

// Every tool in MCP_TOOLS has an explicit entry here. There is
// no read-only fallback — a tool with no entry throws at module load
// (`mcp_tool_missing_annotation:<name>`), so a new tool cannot silently inherit a hint.
const TOOL_ANNOTATIONS = {
  memda_route_query: READ_ONLY_TOOL_ANNOTATION,
  memda_lookup_context: READ_ONLY_TOOL_ANNOTATION,
  // The three context-broker tools read the local brain/profile only.
  memda_context_hint: READ_ONLY_TOOL_ANNOTATION,
  memda_user_profile: READ_ONLY_TOOL_ANNOTATION,
  memda_writing_pack: READ_ONLY_TOOL_ANNOTATION, // reads the local brain only
  memda_writing_record: ADDITIVE_WRITE_TOOL_ANNOTATION, // adds/revokes memories rows, never a destroy
  memda_writing_check: READ_ONLY_TOOL_ANNOTATION, // measures a draft against the owner band, writes nothing
  memda_writing_rule: ADDITIVE_WRITE_TOOL_ANNOTATION, // states/removes a `writing` rule and its host-local pending list; never a destroy
  memda_routing_rule: ADDITIVE_WRITE_TOOL_ANNOTATION, // states/lists/removes a `routing` rule; never a destroy
  memda_claim_state: ADDITIVE_WRITE_TOOL_ANNOTATION, // states/lists/retracts/confirms a claim and its loop re-add guard; never a destroy
  memda_fact: ADDITIVE_WRITE_TOOL_ANNOTATION, // sets/resolves/lists a running fact; additive rows, never a destroy
  memda_postflight_check: READ_ONLY_TOOL_ANNOTATION,
  search_memories: READ_ONLY_TOOL_ANNOTATION,
  remember: ADDITIVE_WRITE_TOOL_ANNOTATION,
  list_people: READ_ONLY_TOOL_ANNOTATION,
  get_brief: READ_ONLY_TOOL_ANNOTATION,
  ask_memda: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  entity_search: READ_ONLY_TOOL_ANNOTATION,
  entity_graph: READ_ONLY_TOOL_ANNOTATION,
  knowledge_timeline: READ_ONLY_TOOL_ANNOTATION,
  knowledge_query: READ_ONLY_TOOL_ANNOTATION,
  brain_stats: READ_ONLY_TOOL_ANNOTATION,
  memda_memory_status: READ_ONLY_TOOL_ANNOTATION,
  memda_live_capabilities: READ_ONLY_TOOL_ANNOTATION,
  memda_ctm_context: READ_ONLY_TOOL_ANNOTATION,
  memda_ctm_remote_access_status: READ_ONLY_TOOL_ANNOTATION,
  memda_list_sources: READ_ONLY_TOOL_ANNOTATION,
  memda_search_sessions: READ_ONLY_TOOL_ANNOTATION,
  memda_get_session: READ_ONLY_TOOL_ANNOTATION,
  memda_context_pack: READ_ONLY_TOOL_ANNOTATION,
  memda_diary_write: IDEMPOTENT_WRITE_TOOL_ANNOTATION,
  memda_diary_read: READ_ONLY_TOOL_ANNOTATION,
  memda_reconnect: IDEMPOTENT_WRITE_TOOL_ANNOTATION,
  // list/status are
  // read-only; delegate/resume are writes that are neither destructive nor idempotent
  // (each spawns a session or advances a worker's own turn) and never reach an open
  // (non-CTM) world -- ADDITIVE_WRITE_TOOL_ANNOTATION already matches that shape exactly.
  memda_list_worker_routes: READ_ONLY_TOOL_ANNOTATION,
  memda_delegate_implementation: ADDITIVE_WRITE_TOOL_ANNOTATION,
  memda_worker_status: READ_ONLY_TOOL_ANNOTATION,
  memda_worker_wait: READ_ONLY_TOOL_ANNOTATION,
  memda_resume_worker: ADDITIVE_WRITE_TOOL_ANNOTATION,
  memda_stop_worker: IDEMPOTENT_WRITE_TOOL_ANNOTATION,
  // The landing tools.
  // status/conflicts/wait only read CTM's queue; submit is a write that is idempotent -- a second
  // submit of the same tip returns the existing job (CTM/CLI own that).
  memda_landing_status: READ_ONLY_TOOL_ANNOTATION,
  memda_landing_submit: IDEMPOTENT_WRITE_TOOL_ANNOTATION,
  memda_landing_wait: READ_ONLY_TOOL_ANNOTATION,
  memda_landing_conflicts: READ_ONLY_TOOL_ANNOTATION,
  ...PROGRAM_GRANT_TOOLS.ANNOTATIONS, ...PROGRAM_TOOLS.ANNOTATIONS, ...SESSION_ASK_TOOLS.ANNOTATIONS, ...OWNER_QUESTION_TOOLS.ANNOTATIONS, // program-family + session-ask + owner-question hints
  ...AGENT_MEMORY_TOOLS.ANNOTATIONS, ...LANDING_TOOLS.ANNOTATIONS, ...GITHUB_MCP_TOOLS.ANNOTATIONS, ...OWNER_PRESENCE_TOOLS.ANNOTATIONS, ...POOL_REPLICAS_TOOLS.ANNOTATIONS, // owner-merge + shared-agent-memory: recall/read read-only, record a write; github: accounts closed-world, read/search open-world readers; owner-presence: memda_owner_presence, a closed-world read; pool-replicas: memda_pool_replicas, a closed-world read
  // Slack + iMessage read tools (defined in mcp-tool-registry.js; their hints come from
  // this one table, resolved through buildMcpToolRegistry). The three Slack readers call
  // a live remote Slack API -> open world. The three iMessage readers read only the local
  // brain mirror of ~/Library/Messages (local data only ->
  // openWorldHint:false).
  memda_slack_read_permalink: READ_ONLY_OPEN_WORLD_TOOL_ANNOTATION,
  memda_slack_read_thread: READ_ONLY_OPEN_WORLD_TOOL_ANNOTATION,
  memda_slack_search: READ_ONLY_OPEN_WORLD_TOOL_ANNOTATION,
  memda_imessage_search: READ_ONLY_TOOL_ANNOTATION,
  memda_imessage_read_chat: READ_ONLY_TOOL_ANNOTATION,
  memda_imessage_list_chats: READ_ONLY_TOOL_ANNOTATION,
  // The two MCP
  // Gmail read tools (defined in mcp-tool-registry.js like the Slack/iMessage readers). They read a
  // live remote Gmail API over the local Google account -> the read-only OPEN-WORLD shape, inlined
  // here (no new require; mcp-contract-annotations.test.js pins this module's require list).
  memda_mail_search: READ_ONLY_OPEN_WORLD_TOOL_ANNOTATION,
  memda_mail_read: READ_ONLY_OPEN_WORLD_TOOL_ANNOTATION,
  // Reading a session that lives
  // on ANOTHER machine in this pool is a closed-world read of the local hub-bridge lane.
  hub_session_read: READ_ONLY_TOOL_ANNOTATION,
  // The hub's own file
  // system. Two readers are closed-world reads of a machine in this pool; `hub_exec` is the one
  // destructive tool in the family — a command can write, and only the user's grant bounds it.
  hub_read_file: READ_ONLY_TOOL_ANNOTATION,
  hub_list: READ_ONLY_TOOL_ANNOTATION,
  // A
  // machine's repo heads and CTM build, over the read-tier `machine.state` op — a closed-world read
  // of a machine in this pool, exactly like `hub_read_file` and `hub_list`.
  hub_machine_state: READ_ONLY_TOOL_ANNOTATION,
  hub_exec: DESTRUCTIVE_TOOL_ANNOTATION,
  // Handing a file to another machine
  // writes on that machine, so it carries the same DESTRUCTIVE hints as `hub_exec` and the same
  // `exec` grant.
  hub_put_file: DESTRUCTIVE_TOOL_ANNOTATION,
  // Listing a hub
  // MCP server's tools is a closed-world read of a machine in this pool; calling one is DESTRUCTIVE
  // — a browser tool can navigate, click and type in a real browser.
  hub_mcp_list_tools: READ_ONLY_TOOL_ANNOTATION,
  hub_mcp_call: DESTRUCTIVE_TOOL_ANNOTATION,
};

// The only way a tool gets hints. Throws (naming the tool) rather than
// defaulting, so an unannotated tool can never be served.
function toolAnnotationsFor(name) {
  const annotations = TOOL_ANNOTATIONS[name];
  if (!annotations) throw new Error('mcp_tool_missing_annotation:' + name);
  return annotations;
}

module.exports = {
  ADDITIVE_WRITE_TOOL_ANNOTATION,
  DESTRUCTIVE_TOOL_ANNOTATION,
  IDEMPOTENT_WRITE_TOOL_ANNOTATION,
  READ_ONLY_OPEN_WORLD_TOOL_ANNOTATION,
  READ_ONLY_TOOL_ANNOTATION,
  TOOL_ANNOTATIONS,
  toolAnnotationsFor,
};
