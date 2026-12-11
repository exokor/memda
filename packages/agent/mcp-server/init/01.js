'use strict';
const S = require('../state');
const buildDegraded = require('../parts/02-build-degraded');
const routeWall = require('../parts/03-route-wall');
const evidenceFrom = require('../parts/04-evidence-from');
const formatSource = require('../parts/05-format-source');
// Cycle break (dependency-lint): parts reach 02-build-degraded through state bound here, after
// every part loads, instead of requiring it back.
S.ensureMcpBrainReadDb = buildDegraded.ensureMcpBrainReadDb; S.executeTool = buildDegraded.executeTool; S.mcpPerfLogsEnabled = buildDegraded.mcpPerfLogsEnabled;




{ const __split_t = require('node:crypto'); S.uuidv4 = __split_t.randomUUID; }
S.brain = require('../../brain');
{ const __split_t = require('../../lib/helper-rules/cell-state'); S.leadGuidanceForMessage = __split_t.leadGuidanceForMessage; }
{ const __split_t = require('../../lib/helper-rules/lead-call-hook'); S.recordLeadToolCall = __split_t.recordLeadToolCall; } // one-line lead-tool hook
{ const __split_t = require('../../loops/brain-write'); S.brainWrite = __split_t.brainWrite; }
{ const __split_t = require('../../brain/knowledge-categories'); S.normalizeKnowledgeCategory = __split_t.normalizeKnowledgeCategory; }
{ const __split_t = require('../../context/mcp-memory-context'); S.renderPromptContext = __split_t.renderPromptContext; S.projectKnowledgeRow = __split_t.projectKnowledgeRow; S.buildLookupSearchInput = __split_t.buildLookupSearchInput; } // The pure memory-context renderer + knowledge projection seam; adds the query-preserving lookup input
S.currentStateMemory = require('../../brain/current-state-memory'); // The context-only current-state policy
S.ctmSessionContext = require('../../memory/ctm-session-context');
S.ctmContextClient = require('../../memory/ctm-context-client');
S.populationReadthrough = require('../../memory/population-readthrough'); // Memory read-through (member side)
{ const __split_t = require('../../worker-resume-result'); S.projectWorkerResumeResult = __split_t.projectWorkerResumeResult; }
S.ctmOperationalContext = require('../../memory/ctm-operational-context');
{ const __split_t = require('../../sources/base'); S.SourceIngestContext = __split_t.SourceIngestContext; }
{ const __split_t = require('../../memory/session-context-page'); S.DEFAULT_SESSION_PAGE_BYTES = __split_t.DEFAULT_SESSION_PAGE_BYTES; S.HARD_SESSION_PAGE_BYTES = __split_t.HARD_SESSION_PAGE_BYTES; S.decodeSessionPageCursor = __split_t.decodeSessionPageCursor; S.defaultCursorSecret = __split_t.defaultCursorSecret; S.encodeSessionPageCursor = __split_t.encodeSessionPageCursor; S.getSessionPageMetrics = __split_t.getSessionPageMetrics; S.normalizeByteLimit = __split_t.normalizeByteLimit; }
{ const __split_t = require('../../sources/builtin'); S.ensureBuiltinSourceAdapters = __split_t.ensureBuiltinSourceAdapters; }
S.sourceRegistry = require('../../sources/registry');
{ const __split_t = require('../../sources/record-types'); S.RECORD_TYPES = __split_t.RECORD_TYPES; }
{ const __split_t = require('../../lib/mcp-integration'); S.memdaAgentMemoryInstructions = __split_t.memdaAgentMemoryInstructions; }
{ const __split_t = require('../../runtime/live-capabilities'); S.getLiveCapabilities = __split_t.getLiveCapabilities; }
{ const __split_t = require('../../memory/recall-accounting'); S.scheduleMemoryRecall = __split_t.scheduleMemoryRecall; }
{ const __split_t = require('../../lib/api-snapshot-store'); S.getApiSnapshot = __split_t.getApiSnapshot; }
{ const __split_t = require('../../lib/artifact-authority'); S.defaultArtifactAuthority = __split_t.defaultArtifactAuthority; }
{ const __split_t = require('../../coding/permission-service'); S.getPermissionReplyStats = __split_t.getPermissionReplyStats; }
{ const __split_t = require('../../llm/worker-mcp-routing'); S.resolveDelegateParentAgentSessionId = __split_t.resolveDelegateParentAgentSessionId; S.callerDoorResponse = __split_t.callerDoorResponse; S.callerDoorBearerOk = __split_t.callerDoorBearerOk; S.applyAdmissionHealth = __split_t.applyAdmissionHealth; S.normalizeWorkerExecutionOptions = __split_t.normalizeWorkerExecutionOptions; S.resolveWorkerWaitResult = __split_t.resolveWorkerWaitResult; S.resolveWorkerStopResult = __split_t.resolveWorkerStopResult; S.projectWorkerWaitResult = __split_t.projectWorkerWaitResult; } // The lead view is applied by the dispatch, after recordLeadToolCall
{ const __split_t = require('../../lib/landing-mcp-tools'); S.callerLandingSessionId = __split_t.callerLandingSessionId; S.executeLandingStatus = __split_t.executeLandingStatus; S.executeLandingSubmit = __split_t.executeLandingSubmit; S.executeLandingWait = __split_t.executeLandingWait; S.executeLandingConflicts = __split_t.executeLandingConflicts; S.executeLandingOwnerMerge = __split_t.executeLandingOwnerMerge; S.landingHintForCaller = __split_t.landingHintForCaller; } // Landing-queue tools + the hint line
S.hubBridgeClient = require('../../memory/hub-bridge-client'); // The hub-bridge lane + its pool probe
// The three simple memory tools. Their behaviour lives in
// lib/agent-memory-tools.js (a frozen-file seam, so mcp-server.js keeps ONE thin row); the
// collaborators are injected here because lib/ may not require the rest of memda.
S.agentMemoryTools = require('../../lib/agent-memory-tools');
S.agentMemoryRecall = require('../../brain/agent-memory-recall');
S.agentMemoryBriefing = require('../../context/agent-memory-briefing');
S.githubTools = require('../../github/tools'); S.githubMcpTools = require('../../lib/github-mcp-tools'); // The three read-only GitHub tools (declared in lib/github-mcp-tools.js, behaviour in github/tools.js — both injected here because lib/ may not require the rest of memda)
S.GITHUB_MCP_DEPS = { githubTools: S.githubTools, ctmContextClient: S.ctmContextClient }; // The composition root's one dependency bundle for the whole family
// memda_owner_presence. Declared in lib/owner-presence-mcp-tools.js (a
// frozen-file seam, so mcp-server.js keeps ONE thin row); both legs are thin adapters over the
// hub-bridge client — the local CTM read, and the read-tier `presence.read` relay op.
S.ownerPresenceTools = require('../../lib/owner-presence-mcp-tools');
S.OWNER_PRESENCE_DEPS = {
  fetchLocal: (opts) => S.hubBridgeClient.fetchOwnerPresence(opts),
  readRemote: (opts) => S.hubBridgeClient.readOwnerPresence(opts),
};
// memda_pool_replicas. Declared
// in lib/pool-replicas-mcp-tools.js (a frozen-file seam, so mcp-server.js keeps ONE thin row); its one
// leg is a read of THIS machine's CTM `GET /api/pool/replicas`, taken through the hub-bridge client's
// own local read `fetchPoolReplicas` — the same transport (and the same module-private `_token`) the
// owner-presence local leg uses. lib/ may not require the rest of memda, so the read is injected here.
S.poolReplicasTools = require('../../lib/pool-replicas-mcp-tools');
S.POOL_REPLICAS_DEPS = {
  fetchReplicas: (opts) => S.hubBridgeClient.fetchPoolReplicas(opts),
};
S.sessionPool = require('../../memory/session-pool'); // The pool legs (hub context + pool search)
S.sessionTitleSearch = require('../../memory/session-title-search'); // The by:'title' mode
{ const __split_t = require('../../lib/query-embed-cache'); S.queryEmbedCacheEnabled = __split_t.queryEmbedCacheEnabled; S.getCachedQueryEmbedding = __split_t.getCachedQueryEmbedding; S.setCachedQueryEmbedding = __split_t.setCachedQueryEmbedding; S.queryEmbedModel = __split_t.queryEmbedModel; }
{ const __split_t = require('../../lib/mcp-usage'); S.recordToolCall = __split_t.recordToolCall; } // Per-call usage counters, flushed by agent.js
{ const __split_t = require('../../lib/mcp-usage-dispatch'); S.createToolCallCompletion = __split_t.createToolCallCompletion; S.requestContext = __split_t.requestContext; } // The completion owner + bounded telemetry reader — bound EAGERLY here, never lazily on a foreground request (a first-request lazy require loads a file under the sync-IO tripwire).
// memda_get_session's page seam (one thin row in executeTool keeps the tool surface here). Its
// collaborators are injected by the call site for the same reason as the memory tools above: lib/
// may not require the rest of memda.
{ const __split_t = require('../../lib/mcp-session-page'); S.executeSessionPage = __split_t.executeSessionPage; }
{ const __split_t = require('../../memory/memory-authorship'); S.normalizeAuthoredBy = __split_t.normalizeAuthoredBy; S.memoryAuthorshipOf = __split_t.memoryAuthorshipOf; S.fetchLimitFor = __split_t.fetchLimitFor; S.filterByAuthor = __split_t.filterByAuthor; }
// Warm the AI-paste index at daemon start, AFTER the line above wired the CTM opener.
// Guarded off under `node --test` (NODE_TEST_CONTEXT), like coding-orchestrator's GWS prewarm, so a
// unit test that merely requires this module never spawns a real worker thread.
if (!process.env.NODE_TEST_CONTEXT) require('../../lib/ai-shingle-index').warmAiShingleIndex();
S.writingTools = require('../../memory/writing-pack'); // memda_writing_pack / memda_writing_record (behaviour lives in the module; this file is size-frozen)
S.DIRECT_SESSION_SOURCE_SCAN_BYTES = 4 * 1024 * 1024;
S.DIRECT_SOURCE_DIAGNOSTIC_CODES = new Set(['jsonl_line_too_large']);
S._embeddings = undefined;
try { S._embeddings = require('../../embeddings'); } catch { S._embeddings = null; }
// The four maintenance MCP tools (memda_repair_status, memda_rebuild_source_index,
// dedup_scan, export_brain) are gone from this surface; their bodies stay in
// lib/maintenance-actions.js and are now reachable only through
// POST /api/memda/system/maintenance/:action (http/system-api.js), which pays its own
// lazy require. The module-init warm-ups those handlers needed are gone with them.










{ const __split_t = require('../../mcp-contract'); S.CONTROL_METHODS = __split_t.CONTROL_METHODS; S.MCP_PROMPTS = __split_t.MCP_PROMPTS; S.MCP_RESOURCES = __split_t.MCP_RESOURCES; S.MCP_RESOURCE_TEMPLATES = __split_t.MCP_RESOURCE_TEMPLATES; S.MCP_TOOLS = __split_t.MCP_TOOLS; S.PROTOCOL_VERSION = __split_t.PROTOCOL_VERSION; S.handleControlMessage = __split_t.handleControlMessage; S.mcpError = __split_t.mcpError; S.mcpResponse = __split_t.mcpResponse; }
{ const __split_t = require('../../lib/mcp-runtime-diagnostics'); S.getMcpRuntimeDiagnostics = __split_t.getMcpRuntimeDiagnostics; }
// The native answer's shape lives beside the output schema it must satisfy.
{ const __split_t = require('../../mcp-worker-schemas'); S.buildNativeDelegateResult = __split_t.buildNativeDelegateResult; }
S.MCP_TOOL_NAMES = new Set(S.MCP_TOOLS.map((tool) => tool.name));
// The one dependency bundle lib/agent-memory-tools.js runs on (the
// caller's live scope comes from CTM, the store from the brain, the brief from the pure renderer).
S.AGENT_MEMORY_DEPS = { ctmContextClient: S.ctmContextClient, recall: S.agentMemoryRecall, brainWrite: S.brainWrite, briefing: S.agentMemoryBriefing, writingPack: S.writingTools, readthrough: S.populationReadthrough, routeTask: (a) => require('../../memory/task-router').routeTask({ ...a, brainDb: S.brain.ensureDb(), embeddings: S._embeddings }), routeRecipe: (label) => require('../../memory/task-router').recipeFor(label), planComplete: (opts) => require('../../llm/model-roles').completeForRole({ ...opts, brain: S.brain }), verifyComplete: (opts) => require('../../llm/model-roles').completeForRole({ ...opts, brain: S.brain }) }; // The recall/read read-through (optional dep: without it the tool stays local); the learned task router; the planner's completion seam (the brain is bound here: without it every role resolves unset); the per-note verifier's seam (without it automatic turns are not verified)

S.mcpRuntimeDiagnostics = S.getMcpRuntimeDiagnostics();

// The four delegated-worker MCP tool handlers. Each is a thin call to
// ctm-context-client.js's CTM HTTP helpers -- no direct import of any CTM
// module, no MCP Tasks extension, no WebSocket. A CTM failure's Error (already shaped
// `<code>: <detail>` by ctm-context-client.js's _wrapCtmDelegateError) is allowed to
// propagate up through executeTool -- the SAME generic tools/call catch every other tool
// in this file relies on (handleMcpMessage's `case 'tools/call'`) turns it into
// `{content:[{type:'text', text:'Error: <code>: <detail>'}], isError:true}`, so no
// per-tool try/catch is needed here.

S.WORKER_STATUS_REPORT_TEXT_CAP_BYTES = 64 * 1024;

// model_providers rows (GET /api/models/providers) carry no model field; per-provider models
// live in model_registry (GET /api/models/registry, lean worker projection). The route listing's
// `default` is the lead agent's routed `default:<agent>` row of delegate_model_prefs (it names
// its route directly), else the built-in below -- the old global model_defaults worker row is
// gone.
// `kind`/`agents` are now derived from the redacted provider row's own
// `upstream_apis` (the feed) via packages/agent/llm/worker-route.js's servableAgents() -- the
// SAME primitive CTM's delegate-worker.js twins for its servability check -- never the
// old ad hoc per-type guess (_workerRouteKind, deleted). An unroutable row (routable:false)
// stays listed (advisory tool, never filters), with agents:[] and the reason in `note`.
{ const __split_t = require('../../llm/worker-route'); S.servableAgents = __split_t.servableAgents; }
{ const __split_t = require('../../llm/worker-model-resolver'); S.resolveWorkerModel = __split_t.resolveWorkerModel; }
{ const __split_t = require('../../llm/worker-delegate-args'); S.resolveDelegateArgs = __split_t.resolveDelegateArgs; S.delegateArgsError = __split_t.delegateArgsError; S.routeThrottledError = __split_t.routeThrottledError; S.proxyHoldError = __split_t.proxyHoldError; S.briefRefusalError = __split_t.briefRefusalError; }
{ const __split_t = require('../../llm/delegate-router'); S.emitRouteDecision = __split_t.emitRouteDecision; }
{ const __split_t = require('../../llm/delegate-lead-prefs'); S.readLeadDelegatePrefs = __split_t.readLeadDelegatePrefs; }
{ const __split_t = require('../../llm/delegate-vendor-default'); S.foldDelegateLadder = __split_t.foldDelegateLadder; }
{ const __split_t = require('../../llm/native-delegate-selection'); S.checkNativeDelegateSelection = __split_t.checkNativeDelegateSelection; S.nativeSelectionRefusalError = __split_t.nativeSelectionRefusalError; }
{ const __split_t = require('../../llm/identity-rank-inputs'); S.buildIdentityRankInputs = __split_t.buildIdentityRankInputs; } // (moved out of buildIdentityResolutionCtx)
{ const __split_t = require('../../llm/task-card'); S.normalizeTaskCard = __split_t.normalizeTaskCard; } // The task card's one validator
S.delegatePrefStore = require('../../brain/delegate-model-prefs-store');

// The routes listing builder lives in llm/worker-routes-result.js (moved out under the file-size freeze).
{ const __split_t = require('../../llm/worker-routes-result'); S.buildWorkerRoutesResult = __split_t.buildWorkerRoutesResult; }

// Delegation-time verify-and-correct
// pre-step. When resolveDelegateArgs's identity tier chose a map row that
// is still grammar-only AND below VERIFY_CONFIDENCE_BELOW, verify JUST that
// one row (verifyPending's own registryId filter, limit 1 -- never the
// background sweep's batch) before the route/model reach CTM, then
// re-resolve ONCE against the freshly-verified map so a correction (or a
// dispute) is reflected in the route actually served this call. A timeout
// or a disputed verdict leaves the map row exactly as verifyPending
// recorded it and this proceeds with the original grammar-derived route --
// never blocks or fails delegation (identity is advisory).
S._delegateVerifyLlmCallerOverride = null;

S.PROFILE_ASPECT_QUERIES = Object.freeze({
  communication_style: ['communication style', 'writing style', 'tone', 'direct feedback', 'evidence based'],
  work_patterns: ['bias-to-action', 'thorough review', 'fix commit', 'test verify', 'debug root cause'],
  preferences: ['preference', 'prefers', 'wants', 'likes', 'explicit request'],
  leadership_style: ['leadership style', 'team strategy', 'direct feedback', 'decision framework'],
  people_context: ['colleague', 'manager', 'team', 'project', 'reports to'],
  // Contact/household/account facts held as knowledge rows.
  // Unlike the keyword aspects above, this one is NOT backed by a keyword list — it is served by
  // brain.readOwnerProfile() (see buildUserProfile). The empty array keeps the shape uniform.
  personal_facts: [],
});

S.__module.exports = {
  handleMcp: formatSource.handleMcp,
  handleMcpMessage: formatSource.handleMcpMessage,
  MCP_TOOLS: S.MCP_TOOLS,
  MCP_RESOURCES: S.MCP_RESOURCES,
  MCP_RESOURCE_TEMPLATES: S.MCP_RESOURCE_TEMPLATES,
  MCP_PROMPTS: S.MCP_PROMPTS,
  executeTool: buildDegraded.executeTool,
  buildContextHint: evidenceFrom.buildContextHint,
  buildPostflightCheck: evidenceFrom.buildPostflightCheck,
  buildUserProfile: evidenceFrom.buildUserProfile,
  lookupMemdaContext: evidenceFrom.lookupMemdaContext,
  readMcpPrompt: formatSource.readMcpPrompt,
  readMcpResource: formatSource.readMcpResource,
  routeMemdaQuery: routeWall.routeMemdaQuery,
  _setDelegateVerifyLlmCallerForTests: buildDegraded._setDelegateVerifyLlmCallerForTests,
  _rawMemorySearch: evidenceFrom.searchMemdaMemories,
  _rawContextEntities: evidenceFrom.safeSearchEntitiesForContext,
};