'use strict';
const S = require('../state');
const pdaemonBreaker = require('../parts/01-daemon-breaker');



require('@memda/shared/network/external-network-guard').armExternalNetworkGuardFromEnv();

{ const __split_t = require('../../../lib/mcp-runtime-diagnostics'); S.getMcpRuntimeDiagnostics = __split_t.getMcpRuntimeDiagnostics; }
{ const __split_t = require('../../../lib/ctm-endpoint'); S.resolveCtmPort = __split_t.ctmPort; }
{ const __split_t = require('../../../lib/mcp-endpoint-file'); S.resolveMemdaPort = __split_t.resolveMemdaPort; S.resolveEndpointCtmPort = __split_t.resolveEndpointCtmPort; }
{ const __split_t = require('../../../mcp-protocol-contract'); S.handleProtocolMessage = __split_t.handleProtocolMessage; }
{ const __split_t = require('../../../lib/helper-rules/cell-state'); S.fetchExploreCellState = __split_t.fetchExploreCellState; S.httpJsonGet = __split_t.httpJsonGet; S.leadAgentFromClientInfo = __split_t.leadAgentFromClientInfo; }
{ const __split_t = require('../../../lib/mcp-stdio-replies'); S.createMcpStdioReplies = __split_t.createMcpStdioReplies; }
{ const __split_t = require('../../../llm/worker-mcp-routing'); S.attachDelegateCallerContext = __split_t.attachDelegateCallerContext; S.resolveCallerParentAgentSessionId = __split_t.resolveCallerParentAgentSessionId; S.callerBearerHeader = __split_t.callerBearerHeader; S.proxyCallerDoorResponse = __split_t.proxyCallerDoorResponse; S.callerBearerStatus = __split_t.callerBearerStatus; S.withCallerBearerStatus = __split_t.withCallerBearerStatus; S.admittedToolTimeoutMs = __split_t.admittedToolTimeoutMs; S.LAUNCH_TOOL_PROXY_TIMEOUT_MS = __split_t.LAUNCH_TOOL_PROXY_TIMEOUT_MS; S.RESUMABLE_WAIT_TOOLS = __split_t.RESUMABLE_WAIT_TOOLS; }
{ const __split_t = require('../../../lib/mcp-daemon-breaker'); S.isReachabilityError = __split_t.isReachabilityError; S.McpDaemonBreaker = __split_t.McpDaemonBreaker; }
{ const __split_t = require('../../../lib/mcp-resumable-wait'); S.normalizeWaitToolBudget = __split_t.normalizeWaitToolBudget; S.runResumableWait = __split_t.runResumableWait; }

// This executable owns the Memda stdio role; discard inherited CTM_PROCESS_ROLE
// so the read-only fallback passes the owner guard (includes its data dir).
delete process.env.CTM_PROCESS_ROLE;
process.env.MEMDA_PROCESS_ROLE = 'memda-mcp-stdio';

S.localBrain = null;
S.localHandleMcpMessage = null;
S.mcpDiagnostics = S.getMcpRuntimeDiagnostics();

// The JSON-RPC reply builders live in lib/mcp-stdio-replies.js so this executable
// (frozen at a file-size ceiling) stays small. Pure move -- the module never requires this
// file; every value it needs is injected here and resolved when a builder runs.
{ const __split_t = S.createMcpStdioReplies({
  env: process.env,
  handleProtocolMessage: S.handleProtocolMessage,
  handleControlMessage: pdaemonBreaker.handleControlMessage,
  toolNameForMessage: pdaemonBreaker._toolNameForMessage,
  memdaPort: pdaemonBreaker._memdaPort,
  ctmPort: pdaemonBreaker._ctmPort,
  breakerSnapshot: pdaemonBreaker._daemonBreakerSnapshot,
  callerBearerStatus: S.callerBearerStatus,
  diagnostics: S.mcpDiagnostics,
  // The stdio transport's own refusal when the daemon is down and the embedded DB fallback is
  // off. It stays here (db-access-boundaries.test.js pins this executable's text) even though
  // the builder that emits it now lives in the module.
  unavailableMessage: (err) => `Memda daemon MCP is unavailable and embedded DB fallback is disabled: ${err.message}`,
}); S._proxyUnavailableResponse = __split_t._proxyUnavailableResponse; S._degradedResponse = __split_t._degradedResponse; S._daemonRecoveringResponse = __split_t._daemonRecoveringResponse; S._toolTimeoutResponse = __split_t._toolTimeoutResponse; S._responseTooLarge = __split_t._responseTooLarge; }

S.embeddedState = {
  activeRequests: 0,
  daemonHandoffPending: false,
  fallbackActive: false,
  openedAt: 0,
  opsServed: 0,
  probeInFlight: false,
  probeTimer: null,
};


S.MAX_PROXY_TIMEOUT_MS = 15 * 60 * 1000;



S.TOOL_PROXY_TIMEOUTS_MS = Object.freeze({
  memda_memory_status: 5000, memda_route_query: 5000,
  memda_live_capabilities: 5000, memda_reconnect: 10000,
  memda_user_profile: 30000, search_memories: 30000,
  entity_search: 15000, entity_graph: 15000,
  knowledge_query: 15000, knowledge_timeline: 15000,
  memda_lookup_context: 60000, memda_context_hint: 60000,
  memda_postflight_check: 60000, memda_search_sessions: 60000,
  memda_get_session: 60000, memda_context_pack: 90000,
  memda_writing_pack: 300000,  // 240000 first-index wait (lib/ai-shingle-index.js INDEX_WAIT_MS) + 55000 pack phases page-cold (row reads measured ~2.7 s cold; the rest < 1 s) + 5000 grace; 10x the 30000 fallback
  memda_writing_check: 320000, // 80000 (30000 corpus leash memory/source-corpus-client.js SOURCE_CORPUS_TIMEOUT_MS + 45000 judge lib/source-check.js JUDGE_DEADLINE_MS + 5000 grace) + 240000 first-index wait (the check builds the pack: memory/writing-check-run.js:139)
  ask_memda: 240000, // The two resumable waits are NOT in this table any more -- normalizeWaitToolBudget owns their budget and _proxyTimeoutForOne adds the 5 s grace.
  memda_imessage_search: 10000, memda_imessage_read_chat: 10000,
  memda_imessage_list_chats: 10000, hub_exec: 125000, // hub bridge: exec 120000 + the client's 2 s grace (memory/hub-bridge-client.js) + 2 s HTTP grace = 124000; 125000 outlasts it.
  memda_mail_search: 60000, memda_mail_read: 60000, // Gmail REST reads over the local account (local-tools calls go up to 45000 ms for a full-message fetch), + grace
  hub_put_file: 605000, // 600000 box driver deadline + 2000 client grace + 3000 HTTP grace
  hub_machine_state: 34000, // 30000 client deadline (DEFAULT_DEADLINE_MS, as the read tools) + 2000 client grace + 2000 HTTP grace
  memda_owner_presence: 34000, // The relay leg is a read-tier `presence.read` — the same 30000 client deadline + 2000 client grace + 2000 HTTP grace as hub_machine_state (the local leg answers in one loopback read)
  memda_pool_replicas: 34000, // A local loopback read of GET /api/pool/replicas — the same 30000 client deadline + 2000 client grace + 2000 HTTP grace as hub_machine_state
  memda_delegate_implementation: S.LAUNCH_TOOL_PROXY_TIMEOUT_MS, memda_resume_worker: S.LAUNCH_TOOL_PROXY_TIMEOUT_MS, // The daemon's own CTM deadline is 30000 (mcp-server.js, delegate + resume) + 5000
});

S.daemonBreaker = null;
S.http = null;

process.on('SIGINT', () => {
  pdaemonBreaker.shutdown();
  process.exit(130);
});
process.on('SIGTERM', () => {
  pdaemonBreaker.shutdown();
  process.exit(143);
});

if (S.__require.main === S.__module) {
  pdaemonBreaker.main().catch((err) => {
    pdaemonBreaker.log(err.stack || err.message);
    pdaemonBreaker.shutdown();
    process.exit(1);
  });
}

// Test seam: the dial target, the one request builder that turns it into headers, and
// the two pure budget builders. Requiring this file is inert (the proxy body only runs as the
// entry point), so these contracts are testable in-process instead of by spawning the stdio client.
S.__module.exports = { daemonHostname: pdaemonBreaker.daemonHostname, daemonRequestParts: pdaemonBreaker._daemonRequestParts, proxyTimeoutForMessage: pdaemonBreaker._proxyTimeoutForMessage, resumableWaitFor: pdaemonBreaker._resumableWaitFor };