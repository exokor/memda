'use strict';
const S = require('../state');
const githubBoot = require('../parts/01-github-boot');
const autoConfigure = require('../parts/02-auto-configure');


process.env.MEMDA_PROCESS_ROLE = process.env.MEMDA_PROCESS_ROLE || 'memda-daemon';


{ const __split_t = require('../../api-memda'); S.routeMemdaApi = __split_t.routeMemdaApi; }
{ const __split_t = require('../../http/auth'); S.getAllowedOrigin = __split_t.getAllowedOrigin; S.isAuthorizedRequest = __split_t.isAuthorizedRequest; S.rejectInvalidOriginRequest = __split_t.rejectInvalidOriginRequest; }
{ const __split_t = require('../../lib/http-route-bootstrap'); S.bootstrapHttpRouteHandlers = __split_t.bootstrapHttpRouteHandlers; S.isMcpHandlerReady = __split_t.isMcpHandlerReady; }
{ const __split_t = require('../../llm/portkey-sync'); S.startPortkeyModelSyncLoop = __split_t.startPortkeyModelSyncLoop; }
{ const __split_t = require('../../http/model-gateways'); S.startBootGatewayResolution = __split_t.startBootGatewayResolution; }
{ const __split_t = require('../../lib/brain-events'); S.getBrainCapabilities = __split_t.getBrainCapabilities; }
{ const __split_t = require('../../lib/process-liveness'); S.isShuttingDown = __split_t.isShuttingDown; S.readLivenessHeartbeatAgeMs = __split_t.readLivenessHeartbeatAgeMs; }
{ const __split_t = require('../../lib/sqlite-connection-budget'); S.getSqliteConnectionBudgetStatus = __split_t.getSqliteConnectionBudgetStatus; }
{ const __split_t = require('../../lib/scheduler'); S.Scheduler = __split_t.Scheduler; }
S.walCheckpointGuard = require('../../lib/wal-checkpoint-guard');
S.eventLoopMonitor = require('../../lib/event-loop-monitor');
{ const __split_t = require('../../lib/resource-governor'); S.getResourceGovernor = __split_t.getResourceGovernor; }
{ const __split_t = require('@memda/shared/sqlite-write-lock'); S.getWriteLockStatus = __split_t.getWriteLockStatus; }
{ const __split_t = require('../../lib/mcp-gateway-client'); S.getMcpGatewayClient = __split_t.getMcpGatewayClient; }
// Plugin remote-op handler + loopback guard, hoisted (no relative require on the request path).
{ const __split_t = require('../../lib/plugin-remote'); S.handlePluginOpsRequest = __split_t.handlePluginOpsRequest; }
{ const __split_t = require('@memda/shared/request-provenance'); S.isLoopbackRequest = __split_t.isLoopbackRequest; }
// The
// migrate-then-fork sequence, its eligibility gate, and the once-latch that
// makes this call site idempotent all now live in one shared module so
// agent.js's early boot phase and this listen callback call the EXACT same
// code — see lib/mcp-gateway-boot.js's header comment for the full story.
{ const __split_t = require('../../lib/mcp-gateway-boot'); S.startMcpGatewayEarly = __split_t.startMcpGatewayEarly; S.getGatewayMigrateOutcome = __split_t.getGatewayMigrateOutcome; S._startGatewayWithMigration = __split_t._startGatewayWithMigration; }
// ONE health surface — lib/health.js composes the /healthz answer
// (composeHealthz) and owns the deps-manifest reader; server.js only gathers
// the in-memory probes below and hands them over.
{ const __split_t = require('../../lib/health'); S.readDepsReadiness = __split_t.readDepsReadiness; S.composeHealthz = __split_t.composeHealthz; }
require('../../memory/agent-memory-runtime-bootstrap').configure();

setImmediate(() => {
  require('../../github/auth-runtime').getGithubAuthRuntime()
    .then(runtime => runtime.controller.reconcilePendingFlows())
    .catch(githubBoot.githubBootReconcileUnavailable);
});
{ const __split_t = require('../../lib/health-probe'); S.probeSafe = __split_t.probeSafe; }
// The two brain-query readiness inputs are in-memory module probes
// (read pool slot state / published snapshot) — never a brain-DB read.
S.brainReadPoolClient = require('../../lib/brain-read-pool-client');
S.apiSnapshotStore = require('../../lib/api-snapshot-store');
{ const __split_t = require('../../lib/boot-job-retry'); S.getIncompleteCount = __split_t.getIncompleteCount; }
{ const __split_t = require('../../lib/http-causal-context'); S.runMemdaHttpRequest = __split_t.runMemdaHttpRequest; }
S.PORT = parseInt(process.env.MEMDA_PORT) || 3457;
S.HOST = process.env.MEMDA_HOST || '127.0.0.1';

// Resolve the optional module at startup; health requests only read its live state.
S.readBrainSchemaState = S.probeSafe(() => require('../../brain').getSchemaState, () => null);

S.__module.exports = { startServer: autoConfigure.startServer, autoConfigureMemdaMcp: autoConfigure.autoConfigureMemdaMcp, warmCodingTurnModuleGraph: githubBoot.warmCodingTurnModuleGraph, _startGatewayWithMigration: S._startGatewayWithMigration, printModelFactsBootCensus: githubBoot.printModelFactsBootCensus };