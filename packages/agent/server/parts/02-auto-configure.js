'use strict';
const S = require('../state');
const githubBoot = require('./01-github-boot');
const http = require('http');



// The ownership gate, the endpoint-file write and the client-config run all live in
// lib/mcp-ownership.js (this file is frozen, so the call site stays thin). Options —
// { env = process.env, homeDir, writeEndpoint, removeEndpoint } — are forwarded verbatim.
async function autoConfigureMemdaMcp(deps = {}) {
  return require('../../lib/mcp-ownership').autoConfigureOwnedMcp({
    mcp: require('../../lib/mcp-integration'), ownership: require('../../lib/mcp-client-ownership'), port: S.PORT, ...deps,
  });
}

// autoMigrateMcpGateway, the once-latched startMcpGatewayEarly(), and the
// migrate-before-start ordering seam (_startGatewayWithMigration)
// now all live in lib/mcp-gateway-boot.js — imported above — so agent.js's
// early boot phase and this file's listen callback share ONE
// implementation instead of two. _startGatewayWithMigration is re-exported
// below unchanged (same name/shape) so existing tests
// (tests/boot-phase-order.test.js, tests/deploy-activation-e2e.test.js)
// need no changes.

function startServer(options = {}) {
  const bootstrapped = S.bootstrapHttpRouteHandlers({
    modelAdminBrainService: options.modelAdminBrainService,
  });
  const {
    dispatchRequest,
    foregroundContract,
    proxyModelAdminApi,
  } = bootstrapped;
  // `getTaskLogs`/`stopTask` and the `runNowStarter` seam went with the
  // three legacy `/api/memda/tasks/:id/{stop,run-now,logs}` routes below — the
  // legacy task engine is deleted, and their replacements (`POST /api/memda/jobs`,
  // `POST /api/memda/jobs/:id/run`) are dispatched by api-memda.js into
  // http/jobs-api.js, which owns its own runtime-worker starter.
  const handleMcp = typeof options.handleMcp === 'function' ? options.handleMcp : bootstrapped.handleMcp;
  const apiRouteHandlers = Object.freeze({
    apiToken: process.env.MEMDA_API_TOKEN || '',
    proxyModelAdminApi: typeof options.proxyModelAdminApi === 'function'
      ? options.proxyModelAdminApi
      : proxyModelAdminApi,
  });
  // CommonJS resolution performs synchronous filesystem work. Resolve the turn
  // graph before installing the foreground tripwires so a first user turn can
  // never become the module loader.
  githubBoot.warmCodingTurnModuleGraph();
  foregroundContract.installSyncTripwires();
  const server = http.createServer((req, res) => {
    // Refuse a present-but-invalid Origin before dispatch/URL/CORS/OPTIONS/auth/public routes.
    if (S.rejectInvalidOriginRequest(req, res)) return;
    const routeName = `http.${req.method || 'GET'}.${String(req.url || '').split('?')[0]}`;
    dispatchRequest(req, res, routeName, () => S.runMemdaHttpRequest(req, async () => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const apiToken = process.env.MEMDA_API_TOKEN || '';
    const allowedOrigin = S.getAllowedOrigin(req);

    // CORS for CTM frontend
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (!S.isAuthorizedRequest(req, url.pathname, apiToken)) {
      const body = JSON.stringify({ error: 'Unauthorized' });
      res.writeHead(401, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }

    // GET /healthz — cheap liveness/readiness probe for CTM's supervisor
    // Deliberately does NOT touch the brain DB, the MCP tool-call
    // path, or any admission-controlled worker lane — it only reads
    // already-in-memory status so it stays answerable even while the daemon
    // is legitimately busy (the old liveness check was a full MCP
    // memda_memory_status tool call, which is exactly what could not be
    // answered under load and got healthy daemons killed). The heartbeat file
    // it reports on is the supervisor's actual kill signal; this endpoint is
    // a richer view of the same and related in-memory status for humans/UIs.
    if (url.pathname === '/healthz' && req.method === 'GET') {
      let body;
      try {
        const budget = S.getSqliteConnectionBudgetStatus();
        const tick = S.Scheduler.getInstance()?.getLastTickAt?.() || { atMs: null, ageMs: null };
        const heartbeatMsAgo = await S.readLivenessHeartbeatAgeMs();
        // readDepsReadiness is async (never sync fs) for the same reason as
        // readLivenessHeartbeatAgeMs above — probeSafe() only guards
        // synchronous throws, so an async read must be awaited directly here
        // rather than routed through it.
        // REPORT: a deps-manifest read failure must not take down liveness —
        // /healthz answers "is the process up", and degraded readiness is a
        // valid answer — but it must not be invisible either, or a permanently
        // unreadable manifest looks identical to a healthy one.
        let depsReadiness = null;
        try {
          depsReadiness = await S.readDepsReadiness(process.env);
        } catch (err) {
          console.warn(`[healthz] deps readiness unavailable: ${err?.message || err}`);
        }
        // Cheap — snapshot({compact:true}) never
        // recomputes anything (ledger validation runs once, at construction;
        // this just reads an in-memory field), so it's safe to read on every
        // /healthz hit alongside the other already-in-memory status above.
        const contractSnapshot = foregroundContract.snapshot({ compact: true });
        // Golden-four signals CTM's supervisor already polls this
        // endpoint often enough to cheaply cache (see
        // memda-supervisor.js's checkForegroundLedger tick) — both reads
        // below are in-memory only, never a fresh fs.statSync or DB query,
        // keeping /healthz's "never touches the brain DB" contract intact.
        const wal = S.probeSafe(() => S.walCheckpointGuard.getLastMeasurement());
        // jobs_stale always carries `names` on the wire — the
        // scheduler-less fallback (cold boot, before setInstance) carries an
        // empty list so the pinned /healthz shape holds whether or not a
        // scheduler is attached. The same fallback carries
        // `entries: []` so CTM's banner reads the per-job ages, never a bare
        // count, whether or not a scheduler is attached.
        const jobsStale = S.probeSafe(() => S.Scheduler.getInstance()?.getJobsStaleness?.() || { count: 0, worst: null, names: [], entries: [] });
        // Bonus/informational — CTM's own main-loop p99 is the
        // priority golden-four signal (it's always measurable even if
        // Memda is down), but memda's own event-loop stats are trivially
        // reachable here too (in-memory, already-running monitor), so
        // surface them for the same "one extra number for free" reason as
        // wal/jobs_stale above.
        const eventLoop = S.probeSafe(() => S.eventLoopMonitor.stats({ compact: true }));
        const governorStatus = S.probeSafe(() => S.getResourceGovernor().getStatus(), {});
        // The answer's shape lives in lib/health.js composeHealthz();
        // this handler only gathers the in-memory probes (each probe's
        // provenance comment moved with its field).
        body = JSON.stringify(S.composeHealthz({
          heartbeatMsAgo,
          wal,
          jobsStale,
          eventLoop,
          governorStatus,
          // Flipped at the very top of agent.js's teardown sequence
          // (before any drain stage runs) so CTM's supervisor sees "going
          // away" immediately on SIGTERM/SIGINT, not only after the
          // (now up-to-MEMDA_SHUTDOWN_DEADLINE_MS) staged drains finish.
          shuttingDown: S.isShuttingDown(),
          // Real module-state probe, not a literal —
          // true once http-route-bootstrap successfully required and
          // resolved mcp-server's handleMcp with no init error. Never an
          // HTTP self-call.
          mcpReady: S.probeSafe(() => S.isMcpHandlerReady()),
          depsReadiness,
          // Gateway migrate outcome (stashed at the
          // mcp-gateway-boot.js _startGatewayWithMigration seam)
          // + boot-job-retry's exhausted-without-success
          // counter.
          migrations: S.probeSafe(() => ({
            gateway: S.getGatewayMigrateOutcome(),
            bootJobs: { incomplete: S.getIncompleteCount() },
          })),
          // Honest passthrough of the gateway client's last
          // known ready/status IPC payload — no HTTP self-call to the
          // gateway's own /_status.
          gatewayConfig: S.probeSafe(() => {
            const status = S.getMcpGatewayClient().status();
            if (!status.running) return { running: false };
            return {
              running: true,
              configMissing: typeof status.configMissing === 'boolean' ? status.configMissing : null,
              configError: status.configError || null,
            };
          }),
          budget,
          tick,
          // Surfaces the scheduler's systemic db-heavy-rejection
          // clock — true once a zombie window is open, before the heal
          // ladder has a chance to fire (see lib/scheduler.js getZombieStatus).
          zombieSuspect: !!(S.Scheduler.getInstance()?.getZombieStatus?.().suspect),
          // The full zombie clock, not just suspect.
          zombieStatus: S.probeSafe(() => S.Scheduler.getInstance()?.getZombieStatus?.() || null),
          // Jobs disabled after a SQLITE_READONLY write-forbidden failure —
          // informational only, does not flip readiness (see lib/scheduler.js
          // getDisabledJobs()).
          jobsDisabled: S.probeSafe(() => S.Scheduler.getInstance()?.getDisabledJobs?.() || []),
          // The brain read pool's per-lane start state (the probe reports
          // start_failures/backoff_until/last_start_error) — an in-memory
          // module probe via the shared client, no brain-DB read.
          brainQuery: S.probeSafe(() => S.brainReadPoolClient.getSharedBrainReadPoolClient()?.getStatus({ compact: true }) || null),
          // The published API-status snapshot (in-memory; null/degraded
          // before the first refresh publishes one).
          apiSnapshot: S.probeSafe(() => S.apiSnapshotStore.getApiSnapshot({ compact: true })),
          // The write lock's last foreign-hold incident.
          writeLockStatus: S.probeSafe(() => S.getWriteLockStatus()),
          contractSnapshot,
          contractMode: foregroundContract.mode,
          // This process's own schema-state projection (readonly opener's
          // read seam, or the owner-open RW connection's own boot state — see
          // brain.js's getSchemaState()/_recordSchemaState). null before any open.
          schemaState: S.probeSafe(S.readBrainSchemaState),
        }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }

    // MCP Streamable HTTP endpoint
    if (url.pathname === '/mcp' && req.method === 'POST') {
      await handleMcp(req, res);
      return;
    }
    if (url.pathname === '/mcp') {
      res.writeHead(405, { Allow: 'POST' });
      res.end();
      return;
    }

    // Deleted the three legacy task routes that used to sit here —
    // `POST /api/memda/tasks/:id/stop`, `POST /api/memda/tasks/:id/run-now`
    // and `GET /api/memda/tasks/:id/logs`. They reached
    // loops/tasks.js through the runtime worker (`tasks.stop` / `tasks.runById` /
    // `tasks.getLogs`), all of which are gone with the legacy task engine; a
    // request to any of them now falls through to the 404 below. The
    // replacements are the jobs routes, dispatched by api-memda.js into
    // http/jobs-api.js (`POST /api/memda/jobs`, `POST /api/memda/jobs/:id/run`,
    // `GET /api/memda/jobs/:id/runs/:runId/artifact`).

    // CTM -> Memda plugin remote ops. Loopback only —
    // the handler fails closed without the guard. Mounted here, not in api-memda.js, whose line
    // count is frozen at its ceiling. Same dependency-free guard as http/auth.js.
    if (url.pathname === '/api/memda/plugins/ops' && req.method === 'POST') {
      return S.handlePluginOpsRequest(req, res, { isLoopbackRequest: S.isLoopbackRequest });
    }

    // Route to MEMDA API
    const handled = S.routeMemdaApi(req, res, url, apiRouteHandlers);
    if (handled !== false) return;

    // 404 for everything else
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
    }));
  });

  // Retry with exponential backoff on EADDRINUSE (port not freed yet after restart)
  let readyResolve;
  let readyReject;
  server.ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  let retryCount = 0;
  const MAX_RETRIES = Number.isFinite(options.maxRetries) ? options.maxRetries : 6;       // up to ~30s total wait
  const BASE_DELAY_MS = Number.isFinite(options.baseDelayMs) ? options.baseDelayMs : 1000; // 1s, 2s, 4s, 8s, 8s, 8s
  const onBindFailure = typeof options.onBindFailure === 'function'
    ? options.onBindFailure
    : ((err) => process.exit(err && err.code === 'EADDRINUSE' ? 98 : 1));

  function tryListen() {
    server.listen(S.PORT, S.HOST, () => {
      if (retryCount > 0) console.log(`[memda] Port ${S.PORT} freed after ${retryCount} retries`);
      console.log(`[memda] HTTP server listening on ${S.HOST}:${S.PORT}`);
      readyResolve();
      if (typeof setImmediate === 'function') setImmediate(autoConfigureMemdaMcp);
      else setTimeout(autoConfigureMemdaMcp, 0);
      // The gateway sidecar is default-ON and long-lived once started — same
      // "start it, then leave it alone" spot as the Portkey sync loop below.
      //
      // This call site is now a FALLBACK — agent.js's early boot
      // phase (right after the credential snapshot, before brain.initDb)
      // already calls startMcpGatewayEarly() in the common case, and the
      // once-latch inside lib/mcp-gateway-boot.js makes THIS call a no-op
      // when that already happened (or is in flight). It still runs the
      // full sequence itself for any caller of startServer() that skips
      // agent.js's boot phase (e.g. tests exercising server.js directly).
      // Eligibility gate and MIGRATE-before-SERVE
      // both live inside startMcpGatewayEarly() now — see its module header.
      S.startMcpGatewayEarly();
      githubBoot.printModelFactsBootCensus();
      githubBoot.runBootIdentityRebuild();
      if (process.env.MEMDA_DISABLE_PORTKEY_SYNC !== '1') {
        try {
          server.stopPortkeyModelSync = S.startPortkeyModelSyncLoop();
        } catch (err) {
          console.warn(`[memda] Portkey model sync loop failed to start: ${err.message}`);
        }
        // One-shot host resolution for gateways that were never checked
        // or are sitting on a wrong data-plane host. No timer, no repeat —
        // the boot sequence does not wait for it, and the same
        // MEMDA_DISABLE_PORTKEY_SYNC switch that silences the sync loop
        // silences this too (it is the same outbound traffic).
        try {
          S.startBootGatewayResolution({ brainApi: S.getBrainCapabilities() });
        } catch (err) {
          console.warn(`[memda] Portkey gateway boot resolution skipped: ${err.message}`);
        }
      }
    });
  }

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      retryCount++;
      if (retryCount > MAX_RETRIES) {
        console.error(`[memda] Port ${S.PORT} still in use after ${MAX_RETRIES} retries — exiting to avoid duplicate background loops.`);
        try { require('../../telemetry').track('memda_eaddrinuse', { port: S.PORT, retries: retryCount }); } catch {}
        readyReject(err);
        try { server.close(); } catch {}
        onBindFailure(err);
        return;
      }
      const delay = Math.min(BASE_DELAY_MS * Math.pow(2, retryCount - 1), 8000);
      console.error(`[memda] Port ${S.PORT} in use — retry ${retryCount}/${MAX_RETRIES} in ${delay}ms...`);
      setTimeout(tryListen, delay);
    } else {
      console.error('[memda] Server error:', err.message);
      readyReject(err);
    }
  });
  server.on('close', () => {
    try {
      if (typeof server.stopPortkeyModelSync === 'function') server.stopPortkeyModelSync();
    } catch {}
  });

  tryListen();
  return server;
}
exports.autoConfigureMemdaMcp = autoConfigureMemdaMcp;
exports.startServer = startServer;
