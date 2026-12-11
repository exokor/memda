// @a4-section agent/1-main -- moved verbatim from ../agent.js (V lines 446-2150) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
const require = srv.$require;
const __dirname = srv.$dirname;
let ActionMemoryWriterClient, Scheduler, _schemaMovedRespawnedVersions, _writeCrashLog, adapterRegistry,
  bootstrapSkills, brain, brainAsync, channelRegistry, checkForUpdates, clampInterval, clampTimeoutMs,
  closeSharedActionMemoryWriterClient, errorSink, getIncidentLog, getMcpGatewayClient, heavyEvalJobsEnabled,
  ingest, loadOrCreateConfig, memdaChat, noEligibleRouteSkip, onShutdownRequest, openProviderKey, path,
  persistEventLoopWarning, recoverLostRuns, reflect, restartCatchupMax, runConnectionProbe, runDueJobs,
  runIfHome, runtimeHealth, sealProviderKeysAtBoot, seedChatDefaultFromEnv, setSharedActionMemoryWriterClient,
  shuttingDown, skipOnNoEligibleRoute, syncOwnedSkills, telemetry, think;
srv.$mirrors({
  ActionMemoryWriterClient: (v) => { ActionMemoryWriterClient = v; }, Scheduler: (v) => { Scheduler = v; },
  _schemaMovedRespawnedVersions: (v) => { _schemaMovedRespawnedVersions = v; },
  _writeCrashLog: (v) => { _writeCrashLog = v; }, adapterRegistry: (v) => { adapterRegistry = v; },
  bootstrapSkills: (v) => { bootstrapSkills = v; }, brain: (v) => { brain = v; },
  brainAsync: (v) => { brainAsync = v; }, channelRegistry: (v) => { channelRegistry = v; },
  checkForUpdates: (v) => { checkForUpdates = v; }, clampInterval: (v) => { clampInterval = v; },
  clampTimeoutMs: (v) => { clampTimeoutMs = v; },
  closeSharedActionMemoryWriterClient: (v) => { closeSharedActionMemoryWriterClient = v; },
  errorSink: (v) => { errorSink = v; }, getIncidentLog: (v) => { getIncidentLog = v; },
  getMcpGatewayClient: (v) => { getMcpGatewayClient = v; },
  heavyEvalJobsEnabled: (v) => { heavyEvalJobsEnabled = v; }, ingest: (v) => { ingest = v; },
  loadOrCreateConfig: (v) => { loadOrCreateConfig = v; }, memdaChat: (v) => { memdaChat = v; },
  noEligibleRouteSkip: (v) => { noEligibleRouteSkip = v; },
  onShutdownRequest: (v) => { onShutdownRequest = v; }, openProviderKey: (v) => { openProviderKey = v; },
  path: (v) => { path = v; }, persistEventLoopWarning: (v) => { persistEventLoopWarning = v; },
  recoverLostRuns: (v) => { recoverLostRuns = v; }, reflect: (v) => { reflect = v; },
  restartCatchupMax: (v) => { restartCatchupMax = v; }, runConnectionProbe: (v) => { runConnectionProbe = v; },
  runDueJobs: (v) => { runDueJobs = v; }, runIfHome: (v) => { runIfHome = v; },
  runtimeHealth: (v) => { runtimeHealth = v; }, sealProviderKeysAtBoot: (v) => { sealProviderKeysAtBoot = v; },
  seedChatDefaultFromEnv: (v) => { seedChatDefaultFromEnv = v; },
  setSharedActionMemoryWriterClient: (v) => { setSharedActionMemoryWriterClient = v; },
  shuttingDown: (v) => { shuttingDown = v; }, skipOnNoEligibleRoute: (v) => { skipOnNoEligibleRoute = v; },
  syncOwnedSkills: (v) => { syncOwnedSkills = v; }, telemetry: (v) => { telemetry = v; },
  think: (v) => { think = v; },
});
// @a4-prelude-end
async function main() {
  // Move THIS daemon into its own systemd
  // scope BEFORE its first fork (startMcpGatewayEarly, below) so a CTM restart cannot reap it. Never throws.
  const { moveSelfToOwnScope } = require('./lib/self-scope');
  await moveSelfToOwnScope({ label: 'memda' });
  console.log('[memda] Starting MEMDA agent daemon...'); { const pluginStatus = require('@memda/shared/plugin-host').loadPlugins({ host: 'memda' }); const activePlugins = pluginStatus.plugins.filter((plugin) => plugin.status === 'active').map((plugin) => plugin.id); if (pluginStatus.plugins.length) console.log(`[memda] Plugins: ${activePlugins.length ? activePlugins.join(', ') : 'none active'} (${pluginStatus.plugins.length - activePlugins.length} failed)`); } // plugins (packages/shared/plugin-host): no plugins -> no log line

  // Liveness heartbeat. Started first, before anything that could block
  // (brain.initDb, initialIngest, ...), so CTM's supervisor has a truthful
  // liveness signal for the daemon's entire lifetime — including the exact
  // busy-but-healthy startup window that used to fail MCP readiness probes
  // and get the process killed. See lib/process-liveness.js.
  const { markShuttingDown, startLivenessHeartbeat } = require('./lib/process-liveness');
  const stopLivenessHeartbeat = startLivenessHeartbeat({
    intervalMs: Number(process.env.MEMDA_LIVENESS_HEARTBEAT_INTERVAL_MS) || undefined,
  });

  // Restart breadcrumb. Read the predecessor's last lifecycle-journal
  // line (written by the CTM supervisor — see
  // packages/ctm/lib/memda-supervisor.js) and log why we were
  // restarted, before anything else can bury it in the boot log.
  try {
    const { lifecycleJournalPath, readLastLifecycleLine, describeRestartReason } = require('./lib/lifecycle-journal');
    const reason = describeRestartReason(readLastLifecycleLine(lifecycleJournalPath()));
    if (reason) console.log(`[memda] ${reason}`);
  } catch {
    /* expected: this is a diagnostic breadcrumb only; a clean predecessor
       end or a missing journal file must not block daemon startup */
  }

  // Boot profiler is opt-in developer diagnostics. It is disabled for normal
  // npx/create-memda users unless MEMDA_RUNTIME_DIAGNOSTICS=1 is set.
  const _bootp = require('./lib/boot-profile');
  const { performance: _perf } = require('perf_hooks');
  const { eventLoopMonitorEnabled, runtimeDiagnosticsEnabled, bootProfileEnabled, flagSnapshot } = require('./lib/diagnostics-flags');
  _bootp.reset();
  let _phaseLast = _perf.now();
  const _phase = (label) => { const n = _perf.now(); _bootp.mark(label, n - _phaseLast); _phaseLast = n; };

  const config = loadOrCreateConfig();
  _phase('loadConfig');
  try {
    const responderMode =
      process.env.MEMDA_RESPONDER_MODE ||
      config?.responder?.mode ||
      config?.memda?.responder?.mode ||
      config?.responder_mode;
    if (responderMode) {
      brain.configureResponderMode(responderMode, {
        source: process.env.MEMDA_RESPONDER_MODE ? 'env' : 'config',
        reason: 'daemon_boot',
      });
    }
  } catch (e) {
    console.warn('[memda] responder mode configure failed:', e.message);
  }

  // Wire the shell-permission CTM bridge ONCE at boot so the coding agent (not just
  // chat) routes run_shell through CTM's unified approver — the user's Permission
  // tab. Without this the coding path's permission-checker had no _ctmBaseUrl, fell
  // to its stricter local DEFAULT_RULES, and parked on commands the tab allows
  // (e.g. `cp`, which the tab allows but local rules default to `ask`). The
  // permission-checker is a process singleton, so one configure() covers every
  // entry point; chat.js still re-configures per turn (idempotent + token refresh).
  // When CTM is unreachable the bridge fails closed to the local rules (no hang).
  try {
    const { configure: configurePermissions } = require('./tools/permission-checker');
    const { resolveApiBaseUrl } = require('./memory/ctm-context-client'); // One resolver; MEMDA_CTM_API=0 = bridge off
    configurePermissions({ ctmUrl: resolveApiBaseUrl(process.env) || null, ctmToken: process.env.CTM_TOKEN });
  } catch (e) { console.warn('[memda] permission bridge configure failed:', e.message); }

  let eventLoopWatchdog = null;
  let rotatingCpuProfiler = null;
  if (eventLoopMonitorEnabled()) {
    // Always-on, low-overhead forensic monitor. It can be explicitly disabled,
    // but does not depend on verbose runtime diagnostics.
    try {
      const eventLoopMonitor = require('./lib/event-loop-monitor');
      rotatingCpuProfiler = await require('./lib/rotating-cpu-profiler').startConfiguredRotatingCpuProfiler({ runtimeDiagnosticsEnabled });
      eventLoopMonitor.start({
        getContext: (windowMs) => {
          let scheduler = null;
          try { scheduler = Scheduler.getInstance()?.getActiveSnapshot?.() || null; } catch { /* expected: scheduler active-snapshot read for the event-loop-monitor context — throws while the Scheduler singleton is still constructing at boot; the context reports scheduler:null */ }
          let runtime = null;
          try { runtime = runtimeHealth.snapshot({ recentLimit: 5, topLimit: 5 }); } catch { /* expected: runtimeHealth.snapshot read for the event-loop-monitor context — throws if the ring buffer is mid-reset; runtime_active/runtime_recent report as empty for this tick only */ }
          let workerPool = null;
          try { workerPool = require('./lib/runtime-worker-pool').getRuntimeWorkerPoolStatus(); } catch { /* expected: runtime-worker-pool status read — throws before the pool is constructed (this monitor starts earlier in boot); the context reports workerPool:null */ }
          let foreground = null;
          try {
            const contract = require('./lib/foreground-contract').getForegroundContract();
            // Attribute using the ACTUAL overlap between the foreground
            // op and this tick's measurement window (windowMs === the event
            // loop monitor's sampleMs) instead of a fixed 15s "recently ended"
            // guess — a query that started well before the window but ran
            // long enough to still be active/ending inside it now attributes
            // correctly either way.
            const contractSnapshot = contract.snapshot({ windowMs: windowMs || 15000 });
            foreground = contractSnapshot.active || contractSnapshot.last_operation || null;
          } catch { /* expected: foreground-contract snapshot read — throws before the contract module is initialised at boot; the context reports foreground:null and attribution is skipped for this tick */ }
          return {
            scheduler,
            runtime_active: runtime?.active || [],
            runtime_recent: runtime?.recent || [],
            worker_pool: workerPool,
            foreground,
          };
        },
        onWarn: persistEventLoopWarning,
        profileRecorder: rotatingCpuProfiler,
      });
      const { EventLoopWatchdogClient } = require('./lib/event-loop-watchdog-client');
      eventLoopWatchdog = new EventLoopWatchdogClient({
        heartbeatMs: Number(process.env.MEMDA_WATCHDOG_HEARTBEAT_MS) || 50,
        thresholdMs: Number(process.env.MEMDA_WATCHDOG_THRESHOLD_MS) || 200,
        logger: console,
        // The worker records a main-thread wedge into the perf-incidents dir, resolved exactly as lib/incident-log.js:18 does.
        wedgeLogPath: path.join(path.resolve(path.join(require('./lib/env-flags').strFlag('MEMDA_DATA_DIR', '') || require('./lib/ctm-data-dir.js').getDataDir(), 'perf-incidents')), `memda-wedge-${process.pid}.jsonl`),
        repoRoot: path.resolve(__dirname, '../..'),
        onIncident: (incident) => {
          const recorded = eventLoopMonitor.recordExternalIncident(incident);
          console.warn(`[memda] external watchdog observed ${recorded.delay_ms}ms heartbeat lateness; class=${recorded.classification}`);
          persistEventLoopWarning({
            maxMs: recorded.delay_ms,
            meanMs: 0,
            p99Ms: 0,
            classification: recorded.classification,
            incident_id: recorded.id,
            contextSummary: 'external watchdog missed heartbeat',
          });
        },
      });
      eventLoopWatchdog.start().catch((error) => {
        console.warn('[memda] external event-loop watchdog unavailable:', error.message);
      });
    } catch (e) { console.warn('[memda] event-loop monitor unavailable:', e.message); }
  }
  if (flagSnapshot().runtime_diagnostics) {
    console.log('[memda] Runtime diagnostics enabled:', JSON.stringify(flagSnapshot()));
  }

  try { await require('./lib/credential-snapshot').startCredentialSnapshot(); }
  catch (error) { console.warn('[memda] credential snapshot unavailable:', error.message); }
  try { require('@memda/shared/platform/secure-fs').verifyBootRoots({ dataRoot: require('node:path').dirname(require('./lib/ctm-data-dir.js').getDataDir()), home: require('@memda/shared/platform/fs-path').homeDir() }); require('./lib/mcp-gateway-boot').startMcpGatewayEarly(); } catch (error) { console.warn('[memda] MCP gateway early-start unavailable:', error.message); } // win32: the gateway migrate takes the client-config lock, whose assertPrivate needs this process's verified roots BEFORE server.js:20 registers them (verifyBootRoots is idempotent; POSIX skips). Early gateway migrate+fork, fire-and-forget, before brain.initDb — see lib/mcp-gateway-boot.js
  // Take the pre-migration backup here, on this async path, so
  // initDb()'s synchronous migration run does not also hold the main thread for the
  // copy (VACUUM INTO measured 12-55 s on the primary — long enough for the 90 s
  // liveness bound's stale heartbeat to look like a dead daemon). Returns null on a
  // fresh install or any failure; initDb() then takes the synchronous backup itself.
  try { await brain.prepareMigrationBackup(); } catch (error) { console.warn('[memda] async pre-migration backup unavailable:', error.message); }
  _phase('brain.prepareMigrationBackup');
  // Init database (auto-creates data directory if needed)
  brain.initDb();
  _phase('brain.initDb'); await sealProviderKeysAtBoot(brain); // seal plaintext provider credentials right after the ladder — see lib/provider-key-at-rest.js
  try { seedChatDefaultFromEnv(brain); } catch (error) { console.warn('[memda] chat default seed skipped:', error.message); }
  const providerType = String(brain.getKv('memda_provider') || 'anthropic').toLowerCase();
  console.log(`[memda] Provider: ${providerType}, Model: ${brain.getKv('memda_model') || 'default'}`);
  try {
    require('./skills/_bundled/gws-workspace/setup').refreshGwsRoutingAtBoot()
      .catch((error) => console.warn(`[memda] gws router boot refresh failed: ${error.message}`));
  } catch (error) {
    console.warn(`[memda] gws router boot refresh unavailable: ${error.message}`);
  }
  // backfillTemporalValidity is a ONE-TIME migration (new knowledge rows already set
  // valid_from on insert). On a large legacy brain it took ~16s on the boot path; it is
  // deferred off the readiness path below (after startServer) so it never blocks port bind.

  // Load API keys from brain DB into env if not already set
  // (setup page stores keys in DB; env var may not be present when spawned by CTM)
  const ENV_KEY_MAP = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', google: 'GOOGLE_API_KEY' };
  const envKey = ENV_KEY_MAP[providerType];
  if (envKey && !process.env[envKey]) {
    try {
      const row = brain.getDb().prepare(
        `SELECT api_key_encrypted FROM model_providers
         WHERE type = ? AND enabled = 1 AND api_key_encrypted IS NOT NULL
         ORDER BY updated_at DESC LIMIT 1`
      ).get(providerType);
      if (row && row.api_key_encrypted) {
        process.env[envKey] = openProviderKey(row.api_key_encrypted, { db: brain.getDb() }); // Sealed at rest — every child (Claude Code, codex, CLI adapters) needs the opened value
        console.log(`[memda] Loaded ${providerType} API key from brain DB`);
      }
    } catch (e) {
      console.warn(`[memda] Could not load API key from brain DB: ${e.message}`);
    }
  }

  if (providerType === 'anthropic' && !process.env.ANTHROPIC_API_KEY) {
    console.warn('[memda] WARNING: ANTHROPIC_API_KEY not set — think/reflect loops will fail.');
    console.warn('[memda] Copy .env.example to .env and add your API key.');
  } else if (providerType === 'openai' && !process.env.OPENAI_API_KEY) {
    console.warn('[memda] WARNING: OPENAI_API_KEY not set for OpenAI provider.');
  } else if (providerType === 'google' && !process.env.GOOGLE_API_KEY && !process.env.GEMINI_API_KEY) {
    console.warn('[memda] WARNING: GOOGLE_API_KEY not set for Google provider.');
  }
  _phase('loadApiKeys');
  brain.setDaemonOwned(); // Prevent bundled skills from closing the shared DB connection
  // --- Storage abstraction wiring (SQLite↔Postgres migration, Chunk 1) -------
  // Route a small allowlist of brain ops through the active StorageBackend. In
  // the default `sqlite` mode this delegates straight to brain.* (a provable
  // no-op). Wrapped so a misconfigured flag can never crash boot — on any error
  // we stay on direct SQLite passthrough and log loudly.
  try {
    const storage = require('@memda/shared/storage');
    const env = storage.readStorageEnv('MEMDA');
    let pg = null;
    let parity;
    let ledger = null;
    const fanoutMode = env.backend === 'fanout-sqlite-pg' || env.backend === 'fanout-pg-sqlite';
    if (fanoutMode && env.pgVisibility !== 'direct') {
      throw new Error(`MEMDA_DB_BACKEND=${env.backend} requires MEMDA_DB_PG_VISIBILITY=direct; "${env.pgVisibility}" is not implemented`);
    }
    if (env.backend !== 'sqlite') {
      if (!env.pgUrl) throw new Error(`MEMDA_DB_BACKEND=${env.backend} requires MEMDA_DB_PG_URL`);
      const sourceIdentity = () => {
        const sqlitePath = brain.getDbPath && brain.getDbPath();
        return sqlitePath ? { schema: 'memda', sqlitePath } : null;
      };
      pg = new storage.PgBackend({
        url: env.pgUrl,
        sourceIdentity,
        logger: console,
        poolOptions: env.pgPoolOptions,
        readCacheMs: env.readCacheMs,
        preparedStatements: env.preparedStatements,
        nativePipelineEnabled: env.nativePipeline,
        nativePipelineSize: env.nativePipelineSize,
        nativePipelineTimeoutMs: env.nativePipelineTimeoutMs,
      }); // lazy-pulls 'pg' only here
      parity = new storage.PgParityLogger(
        storage.createPgPool(env.pgUrl, env.pgTelemetryPoolOptions),
        { sourceIdentity, logger: console, ownsPool: true },
      );
      if (fanoutMode) {
        ledger = new storage.PgOperationLedger(pg.pool, { schema: 'memda' });
      }
      // Contamination guard: loudly flag (never block) if this Postgres already
      // mirrors a DIFFERENT SQLite brain — the proven cause of phantom drift.
      try {
        const sqlitePath = brain.getDbPath && brain.getDbPath();
        if (sqlitePath) storage.assertSourceIdentity(pg.pool, { schema: 'memda', fingerprint: storage.sqliteFingerprint(sqlitePath), sqlitePath }, { mode: 'warn' }).catch((error) => console.warn('[memda] pg source-identity guard query failed: ' + (error?.message || error)));
      } catch (error) { console.warn('[memda] pg source-identity guard skipped (sqlite fingerprint unreadable): ' + (error?.message || error)); }
    }
    const backend = storage.buildBackend(env.backend, {
      sqlite: new storage.SqliteBackend(brain, { databaseId: 'memda', ownerToken: storage.claimSqliteOwnerToken({ databaseId: 'memda', ownerId: 'memda-agent-storage' }) }),
      pg,
      parity,
      sampleRate: env.sampleRate,
      failMode: env.failMode,
      executorOptions: {
        ...env.executorOptions,
        reportError: (event, error, details) => errorSink.report('storage', event, error, details),
      },
      recheckMs: env.recheckMs,
      parityDetailMode: env.parityDetailMode,
      compareSelf: env.compareSelf,
      deferKey: env.deferKey,
      divergenceLogRateLimitMs: env.divergenceLogRateLimitMs,
      durableOps: env.durableOps,
      fanoutStartMode: env.fanoutStartMode,
      pgVisibility: env.pgVisibility,
      ledger,
      ledgerRequired: env.ledgerRequired,
    });
    const brainOps = storage.pgImplementedOpsFor(brain);
    const passthrough = backend instanceof storage.SqliteBackend && env.fastpathSqlite;
    const brainOverrides = storage.buildOverrides(backend, {
      ops: brainOps,
      allow: env.allow,
      passthrough,
    });
    brainAsync.configure({ overrides: brainOverrides });
    if (env.backend !== 'sqlite' || env.wildcardBlocked) {
      const line = storage.describeStorageBoot('Memda brain', env, { opsCount: brainOps.length, allowedCount: Object.keys(brainOverrides).length });
      if (env.wildcardBlocked) console.warn(line); else console.log(line);
    }
  } catch (e) {
    console.error('[storage] brain wiring failed — staying on direct SQLite passthrough:', e.message);
  }
  // NOTE: the daily backup is registered as a scheduler job below (name: 'daily-backup'),
  // NOT run here — it must never block boot / port bind / MCP readiness.

  // Embedding subsystem init is DEFERRED off the readiness path (see after startServer).
  // It's optional + degrades gracefully (boot-time memory inserts queue for the backfill
  // job to embed later), and on the live brain it cost ~15s — which must not block port
  // bind / MCP readiness.
  bootstrapSkills();
  syncOwnedSkills();
  _phase('bootstrap(skills)');

  // Ensure the default auth profile exists.
  // Idempotent — safe to call every boot. Existing skills with NULL
  // auth_profile_id continue to use globals; new skills can opt into the
  // 'default' profile or define their own (e.g. 'work-slack').
  try {
    const { ensureDefaultProfile } = require('./auth/profiles');
    ensureDefaultProfile();
  } catch (err) {
    console.warn('[memda] Auth profile setup failed (non-fatal):', err.message);
  }

  // Version check (async, non-blocking) — alert if a newer version is on npm.
  // Track it so source/dev restarts can show whether npm/network checks are
  // competing with the first scheduler ticks.
  if (process.env.MEMDA_DISABLE_UPDATE_CHECKS === '1') {
    console.log('[memda] Update check disabled (MEMDA_DISABLE_UPDATE_CHECKS=1)');
  } else {
    const op = runtimeHealth.beginOperation('agent.checkForUpdates');
    checkForUpdates()
      .then(() => op.end({ ok: true }))
      .catch((err) => op.end({ ok: false, error: err }));
  }

  // Skill-reference sync (Learn+Reference system) does per-skill filesystem reads + a
  // skill_reference scan of the memories table — hundreds of ms to seconds on a large
  // brain. It is NOT needed for the daemon to serve requests, so it runs deferred off the
  // readiness path (after startServer) rather than blocking port bind. See below.
  _phase('skillRefSync+authProfile');

  // Set owner from config
  if (config.owner) {
    if (config.owner.name) brain.setOwner('name', String(config.owner.name).slice(0, 200));
    if (config.owner.first_name) brain.setOwner('first_name', String(config.owner.first_name).slice(0, 100));
    if (config.owner.last_name) brain.setOwner('last_name', String(config.owner.last_name).slice(0, 100));
    if (config.owner.timezone) brain.setOwner('timezone', String(config.owner.timezone).slice(0, 50));
  }
  console.log(`[memda] Owner: ${await brainAsync.getOwnerName()}`);

  // Build adapter list via the plugin registry. Live-loop adapters
  // declare mode=poll and an enabledByDefault flag; we walk them here
  // and instantiate the ones the config enables.
  adapterRegistry.ensureBootstrapped();
  const adapters = [];
  // FDA alert helper shared with lib/scheduler-worker-jobs.js.
  const { buildHealthReporter } = require('./adapters/imessage');
  const { brainWrite } = require('./loops/brain-write');
  const imessageKvStore = { getKv: (key) => brain.getKv(key), setKv: (key, value) => brainWrite('setKv', key, value) };
  const adapterCtorOpts = {
    slack: () => ({
      ownerNames: [config.owner?.name, config.owner?.first_name].filter(Boolean),
    }),
    'imessage-history': () => ({ // id 'imessage' taken by channels/imessage-channel.plugin.json; configKey/checkpoint/source stay 'imessage'
      services: config.adapters?.imessage?.services,
      onHealth: buildHealthReporter(imessageKvStore),
    }),
  };

  for (const entry of adapterRegistry.list({ mode: 'poll' })) {
    if (!adapterRegistry.isPollEnabledByConfig(entry.manifest, config)) continue;
    const optsFn = adapterRegistry.has(entry.id) && adapterCtorOpts[entry.id];
    const inst = adapterRegistry.instantiate(entry.id, optsFn ? optsFn() : {});
    if (inst) {
      adapters.push(inst);
      console.log(`[memda] ${entry.manifest.label || entry.id} adapter enabled`);
    }
  }
  console.log(`[memda] ${adapters.length} adapter(s) active`);
  _phase('adapters');

  // Journal and other latency-sensitive writes are fire-and-forget from coding
  // runs, so the daemon-owned worker must already be ready before any channel or
  // HTTP request can start one. Starting it lazily on the first journal would put
  // worker construction and Brain initialization on that request's main thread.
  const { createBrainOwnerWorkerClient, setSharedBrainOwnerClient } = require('./lib/brain-owner-worker-client');
  const ownerShutdownRequests = require('./lib/brain-owner-signal-drain').createShutdownRequestDispatcher({ closeOwnerClient: () => brainOwnerWorkerClient.close(), logger: console });
  const brainOwnerWorkerClient = createBrainOwnerWorkerClient({
    dbPath: brain.getDbPath(),
    requestTimeoutMs: clampTimeoutMs(
      process.env.MEMDA_BRAIN_OWNER_WORKER_TIMEOUT_MS,
      10000
    ),
    logger: console,
    onShutdownRequest: (signal) => ownerShutdownRequests.dispatch(signal),
    // The owner worker's schema moved under it — old code must stop writing
    // and restart onto the new code. Reuses the SAME exempt self-restart exit as
    // the scheduler's zombie-unrecoverable path above (CTM's supervisor already
    // exempts exit code 9 from backoff-forever), once per nowVersion.
    onSchemaMoved({ bootVersion, nowVersion }) {
      if (_schemaMovedRespawnedVersions.has(nowVersion)) return;
      _schemaMovedRespawnedVersions.add(nowVersion);
      console.error(`[memda] brain schema moved under running code (boot=${bootVersion} now=${nowVersion}) — exiting for supervisor respawn (code 9)`);
      // Same crash-log/telemetry line the sibling
      // zombie-unrecoverable exit above writes, so this restart is
      // attributable from the crash log rather than a bare exit(9).
      const err = new Error(`Brain schema moved under running code: boot=${bootVersion} now=${nowVersion}`);
      err.code = 'BRAIN_SCHEMA_AHEAD';
      _writeCrashLog('BRAIN SCHEMA MOVED', err);
      try { telemetry.trackError('brain_schema_moved', err); } catch { /* expected: telemetry.trackError for the schema-moved event — telemetry is a side-channel; the crash log written on the previous line is the durable record */ }
      if (process.env.MEMDA_PROCESS_ROLE === 'memda-daemon') process.exit(9);
    },
  });
  const brainOwnerStartOp = runtimeHealth.beginOperation('agent.brainOwnerWorker.start');
  try {
    await brainOwnerWorkerClient.start();
    setSharedBrainOwnerClient(brainOwnerWorkerClient);
    brainOwnerStartOp.end({ ok: true });
  } catch (error) {
    brainOwnerStartOp.end({ ok: false, error });
    try { await brainOwnerWorkerClient.close({ timeoutMs: 1500 }); } catch { /* expected: close of the owner-worker client whose start() just failed — a worker that never came up has no channel to close; the start error is rethrown on the next line */ }
    throw error;
  }
  _phase('brainOwnerWorker');

  const { createBrainReadPoolClient } = require('./lib/brain-read-pool-client');
  const { stopApiSnapshotPublisher } = require('./lib/api-snapshot-store');
  const { startBrainQueryService } = require('./lib/brain-query-service-boot');
  const brainReadPoolClient = createBrainReadPoolClient({
    dbPath: brain.getDbPath(),
    requestTimeoutMs: clampTimeoutMs(process.env.MEMDA_BRAIN_READ_TIMEOUT_MS, 2000),
    recordIncident(type, details) {
      getIncidentLog().recordDeduplicated({
        type,
        operation: details.op,
        result_bytes: details.resultBytes,
        max_result_bytes: details.maxResultBytes,
      }, { fingerprint: `${type}:${details.op}` });
    },
    logger: console,
  });
  // The read client is published to the shared slot and never closed
  // here, so a failed or slow start cannot disable every brain read route for
  // the life of the process; the snapshot publisher never rejects.
  const brainReadStartOp = runtimeHealth.beginOperation('agent.brainQueryService.start');
  const brainQueryBoot = await startBrainQueryService({
    client: brainReadPoolClient,
    op: brainReadStartOp,
  });
  _phase('brainQueryService');
  _bootp.mark('brainQuery.firstRefreshMs', Number(brainQueryBoot.snapshot?.last_refresh?.duration_ms) || 0);

  const {
    createJournalRetryConsumer,
    createJournalWriteDispatcher,
  } = require('./coding/session-journal');
  const journalRetryConsumer = createJournalRetryConsumer({
    dispatcher: createJournalWriteDispatcher({ client: brainOwnerWorkerClient }),
    env: process.env,
    logger: console,
  });

  // Action-memory contains tool trajectories, so it is an explicit opt-in
  // artifact workflow. Ordinary Memda sessions must not create or grow its
  // SQLite database.
  const actionMemoryLiveWrites = ['1', 'true', 'yes'].includes(
    String(process.env.MEMDA_ACTION_MEMORY_LIVE_WRITES || '').trim().toLowerCase(),
  );
  if (actionMemoryLiveWrites) {
    const actionMemoryWriterClient = new ActionMemoryWriterClient({
      maxPending: process.env.MEMDA_ACTION_MEMORY_WRITER_MAX_PENDING,
      requestTimeoutMs: process.env.MEMDA_ACTION_MEMORY_WRITER_TIMEOUT_MS,
      closeTimeoutMs: process.env.MEMDA_ACTION_MEMORY_WRITER_CLOSE_TIMEOUT_MS,
      logger: console,
      onEvent: (event) => {
        if (event?.type === 'action_memory_writer_error' || event?.type === 'action_memory_writer_backpressure') {
          runtimeHealth.recordEvent?.(event.type, event);
        }
      },
    });
    const actionMemoryStartOp = runtimeHealth.beginOperation('agent.actionMemoryWriter.start');
    try {
      await actionMemoryWriterClient.start();
      setSharedActionMemoryWriterClient(actionMemoryWriterClient);
      actionMemoryStartOp.end({ ok: true });
    } catch (error) {
      actionMemoryStartOp.end({ ok: false, error });
      try { await actionMemoryWriterClient.close(); } catch { /* expected: close of the action-memory writer whose start() just failed — a worker that never came up has no channel to close; the start error is console.error'd two lines below */ }
      process.env.MEMDA_ACTION_MEMORY_LIVE_WRITES = '0';
      console.error(`[action-memory-writer] Disabled live audit writes after prestart failure: ${error.message}`);
    }
  }
  _phase('actionMemoryWriter');

  // Initialize messaging channels via the plugin registry.
  // Each channel manifest declares its configKey + required config paths;
  // we walk the registered channels, check enablement, and instantiate.
  channelRegistry.ensureBootstrapped();
  const channels = [];
  const channelCtorOpts = {
    imessage: () => ({
      buddyId: config.channels.imessage.buddy_id,
      onMessage: async (text /* , sender */) => {
        const result = await memdaChat(text, { channel: 'imessage' });
        return result.reply;
      },
    }),
    telegram: () => ({
      botToken: config.channels.telegram.bot_token,
      ownerChatId: config.channels.telegram.owner_chat_id,
      onMessage: async (text /* , sender */) => {
        const result = await memdaChat(text, { channel: 'telegram' });
        return result.reply;
      },
    }),
  };

  for (const entry of channelRegistry.list()) {
    if (!channelRegistry.isEnabledByConfig(entry.manifest, config)) continue;
    if (!channelRegistry.configRequirementsSatisfied(entry.manifest, config)) {
      console.warn(`[memda] Channel "${entry.id}" enabled but missing required config — skipping`);
      continue;
    }
    const optsFn = channelCtorOpts[entry.id];
    if (!optsFn) {
      console.warn(`[memda] Channel "${entry.id}" registered but no constructor opts builder — skipping (3rd-party plugins should register their own bootstrap)`);
      continue;
    }
    const ch = channelRegistry.instantiate(entry.id, optsFn());
    if (ch) {
      channels.push(ch);
      console.log(`[memda] ${entry.manifest.label || entry.id} channel enabled`);
    }
  }

  // Start all channels
  for (const ch of channels) {
    ch.start().catch(err => console.error(`[memda] Channel ${ch.name} start failed:`, err.message));
  }
  if (channels.length > 0) {
    console.log(`[memda] ${channels.length} channel(s) started`);
  }
  _phase('channels');

  // Always start HTTP server — MEMDA API should be independently reachable
  const { startServer } = require('./server');
  let httpServer;
  const startServerOp = runtimeHealth.beginOperation('agent.startServer');
  try {
    const _serverT0 = _perf.now();
    httpServer = startServer();
    if (httpServer && httpServer.ready) await httpServer.ready;
    _bootp.mark('startServer(portBind)', _perf.now() - _serverT0);
    _phaseLast = _perf.now();
    _bootp.done();
    if (bootProfileEnabled()) console.log(_bootp.summary());
    startServerOp.end({ ok: true });
    // Readiness and the single Brain owner are established before backlog work
    // begins. The consumer's first pass is timer-scheduled and never blocks boot.
    journalRetryConsumer.start();
  } catch (e) {
    startServerOp.end({ ok: false, error: e });
    console.error('[memda] HTTP server failed to start:', e.message);
    try { await closeSharedActionMemoryWriterClient(); } catch { /* expected: action-memory writer close on the fatal HTTP-bind path — a close error must not skip the remaining closes before process.exit below */ }
    try { stopApiSnapshotPublisher(); } catch { /* expected: API snapshot publisher stop on the fatal HTTP-bind path — a stop error must not skip the remaining closes before process.exit below */ }
    try { await brainReadPoolClient.close({ timeoutMs: 1500 }); } catch { /* expected: read-pool client close on the fatal HTTP-bind path — a close error must not skip the owner-worker close before process.exit below */ }
    try { await brainOwnerWorkerClient.close({ timeoutMs: 1500 }); } catch { /* expected: owner-worker client close on the fatal HTTP-bind path — the bind error is already console.error'd above and process.exit follows regardless */ }
    process.exit(e && e.code === 'EADDRINUSE' ? 98 : 1);
  }

  // MCP tool-usage counters accumulate in memory and flush
  // as deltas every 60s (lib/mcp-usage.js) into brain's mcp_tool_usage table. This is
  // the daemon-side MCP surface being set up, so the flusher starts here; it is
  // stopped in the shutdown telemetry_flush stage below. The writer routes through
  // brainWrite — BOTH delta arrays — so the owner worker stays the single writer.
  const mcpUsageShutdown = require('./lib/mcp-usage-shutdown').startMcpUsageShutdown(httpServer, brainWrite); // Cohesive usage startup + shutdown
  const { getRuntimeWorkerPool } = require('./lib/runtime-worker-pool');
  const { supportedSchedulerWorkerJobs } = require('./lib/scheduler-worker-jobs');
  const { startBootJobWithRetry } = require('./lib/boot-job-retry');
  // The daemon's ONE owner-request handler: the runtime process pool forwards its
  // children's brainOwnerRequest messages here, and script-skill-runner
  // hosts the very same handler for the script-skill child it spawns, so a bridged
  // script skill writes through the owner exactly as a runtime worker does.
  const ownerRequestHandler = async (request) => {
    if (!request || request.type !== 'brainOwnerRequest') {
      const err = new Error('Unsupported runtime worker parent request');
      err.code = 'MEMDA_RUNTIME_PARENT_REQUEST_UNSUPPORTED';
      throw err;
    }
    return await brainOwnerWorkerClient.request(request.op, request.payload || {}, request.options || {});
  };
  const runtimeWorkerPool = getRuntimeWorkerPool({ workerRequestHandler: ownerRequestHandler });
  require('./skills/script-skill-runner').setOwnerRequestHandler(ownerRequestHandler);
  const runRuntimeJob = async (jobName, _legacyFallback, options = {}) => {
    if (!supportedSchedulerWorkerJobs().includes(jobName)) {
      const error = new Error(`Runtime worker does not support scheduler job: ${jobName}`);
      error.code = 'MEMDA_UNSUPPORTED_WORKER_JOB';
      throw error;
    }
    if (!runtimeWorkerPool) {
      const error = new Error(`Runtime worker pool unavailable for scheduler job: ${jobName}`);
      error.code = 'MEMDA_RUNTIME_WORKER_UNAVAILABLE';
      throw error;
    }
    const schedulerPool = options.schedulerPool || options.poolName || options.pool || undefined;
    return runtimeWorkerPool.request('scheduler.runJob', {
      jobName,
      ...(schedulerPool ? { schedulerPool } : {}),
      trigger: options.trigger || 'agent',
      modelOverride: options.modelOverride || null,
    }, {
      timeoutMs: options.timeoutMs || 0,
      heavy: true,
      criticality: options.criticality || 'background',
      ...(schedulerPool ? { poolName: schedulerPool, schedulerPool } : {}),
      lane: options.lane,
      priority: options.priority,
      terminateOnTimeout: (options.timeoutMs || 0) > 0,
    });
  };
  const startRetriedBootJob = (name, operationName, run, onSuccess) => {
    const operation = runtimeHealth.beginOperation(operationName);
    const controller = startBootJobWithRetry(name, run, {
      onReport: (report) => {
        telemetry.track('boot_job_incomplete', report);
        getIncidentLog().recordDeduplicated({
          type: 'memda_boot_job_incomplete',
          operation: name,
          error_code: report.code,
          reason: report.reason,
          attempts: report.attempts,
          elapsed_ms: report.elapsed_ms,
        }, { fingerprint: `memda_boot_job_incomplete:${name}` });
      },
    });
    controller.completion.then((result) => {
      if (result.ok) {
        operation.end({ ok: true, meta: { attempts: result.attempts } });
        try { onSuccess?.(result.value); } catch (error) {
          console.warn(`[memda] Boot job "${name}" completion hook failed:`, error.message);
        }
        return;
      }
      const error = new Error(result.reason || `${name} did not complete`);
      error.code = result.code;
      operation.end({ ok: false, error, meta: { attempts: result.attempts } });
    }).catch((error) => {
      operation.end({ ok: false, error });
      console.error(`[memda] Boot job "${name}" retry controller failed:`, error.message);
    });
    return controller;
  };

  // Deferred, off the readiness path: heavy/optional init that must not delay port bind +
  // MCP readiness. Runs a few seconds after the server is up (the readiness probe completes
  // first). unref'd so it never holds the process. Sub-phase timings are still captured in
  // the boot profile (the marks append after startServer), so /api/memda/boot-profile shows
  // exactly which embeddings sub-step is slow on the live brain.
  setTimeout(() => {
    const EMBEDDINGS_INIT_REARM_MS = 300000; // Re-select every 5 min until a model is active
    // The boot embedding_status ping is sent ONCE,
    // from this init success path, after init() resolved AND a fresh reachability probe completed — never
    // from a cold cache before init (which reported provider_unreachable while memory search worked).
    let bootEmbeddingPingSent = false;
    const sendBootEmbeddingPing = async () => {
      if (bootEmbeddingPingSent) return;
      bootEmbeddingPingSent = true;
      const embeddings = require('./embeddings');
      await embeddings.refreshProviderReachability();
      embeddings.trackEmbeddingStatus('boot');
    };
    const armEmbeddingsInitJob = () => startRetriedBootJob(
      'deferred:embeddings-init', 'agent.deferred.embeddingsInit',
      () => runRuntimeJob('deferred:embeddings-init', async () => ({ ok: true, active: (await require('./embeddings').init()) === true }),
        { trigger: 'deferred-init', timeoutMs: 120000, criticality: 'background' }),
      (initResult) => {
        sendBootEmbeddingPing().catch((err) => console.warn('[memda] boot embedding_status ping failed:', err.message)); // REPORT: anonymous side-channel; never blocks the init job
        if (initResult?.active === false) setTimeout(armEmbeddingsInitJob, EMBEDDINGS_INIT_REARM_MS).unref?.(); /* deadline-exempt: retry cadence for provider re-selection, not a deadline; unref'd, each run bounded by the 120000 ms job timeout */
      },
    );
    armEmbeddingsInitJob();
    const armTemporalBackfillJob = () => startRetriedBootJob( // Sliced/bounded — re-arm (5s, unref'd) until done:true
      'deferred:temporal-backfill', 'agent.deferred.temporalBackfill',
      () => runRuntimeJob('deferred:temporal-backfill', () => brain.backfillTemporalValidity()
        .then((r) => ({ rows: r.processed || 0, done: r.done })), { trigger: 'deferred-init', timeoutMs: 120000, criticality: 'background' }),
      (temporalResult) => {
        const n = temporalResult?.rows || 0;
        if (n > 0) console.log(`[memda] Temporal-validity backfill slice completed (${n} rows, deferred off boot)`);
        if (temporalResult?.done === false) setTimeout(armTemporalBackfillJob, 5000).unref?.();
      },
    );
    armTemporalBackfillJob();
    startRetriedBootJob(
      'deferred:skill-reference-sync',
      'agent.deferred.skillReferenceSync',
      () => runRuntimeJob('deferred:skill-reference-sync', async () => {
        const { syncSkillReferences, checkImportedSkillUpdates } = require('./skills/claude-code-reader');
        const syncResult = await syncSkillReferences();
        const updates = await checkImportedSkillUpdates();
        return { synced: syncResult.synced || 0, updates: updates.length || 0, updateNames: updates.map(u => u.name + '(' + u.action + ')') };
      }, { trigger: 'deferred-init', timeoutMs: 120000, criticality: 'background' }),
      (refResult) => {
        if (refResult.synced > 0) console.log(`[memda] Synced ${refResult.synced} skill references to brain (deferred off boot)`);
        if (refResult.updates > 0 && Array.isArray(refResult.updateNames)) console.log(`[memda] Imported skill updates: ${refResult.updateNames.join(', ')}`);
      },
    );
  }, 2000).unref?.();

  // Start telemetry (anonymous, opt-out via MEMDA_TELEMETRY=0)
  telemetry.printNoticeIfFirstRun();
  telemetry.start();
  telemetry.track('boot', {
    channels: channels.map(c => c.name),
    adapters: adapters.map(a => a.constructor?.name || 'unknown'),
  });
  telemetry.trackFunnelStep('boot');

  // A `running` job_run left behind by a crash is
  // not a job that is still running. An earlier change deleted the legacy
  // `recoverInterruptedTasks()` boot step with loops/tasks.js — `jobs` is now the
  // only scheduled-work store, so `recoverLostRuns()` is the whole recovery.
  try {
    const lost = await recoverLostRuns();
    if (lost > 0) console.log(`[memda] Marked ${lost} interrupted job run(s) lost`);
  } catch (err) {
    console.warn('[memda] Lost-run recovery skipped:', err && err.message); // REPORT: recovery is a boot-time repair; a failure here must not block the daemon
  }

  const initialThinkTimeoutMs = clampTimeoutMs(
    process.env.MEMDA_INITIAL_THINK_WORKER_TIMEOUT_MS,
    60000
  );
  let initialThinkStarted = false;
  const startInitialThink = () => {
    if (initialThinkStarted) return;
    initialThinkStarted = true;
    console.log('[memda] Running initial think...');
    startRetriedBootJob(
      'think',
      'agent.initialThink',
      () => runRuntimeJob('think', () => think.runOnce(), {
        trigger: 'initial-think',
        timeoutMs: initialThinkTimeoutMs,
        schedulerPool: 'llm',
        lane: 0,
        priority: 2,
        criticality: 'background',
      }),
      (thinkResult) => {
        console.log(`[memda] Initial think: ${thinkResult.memoriesProcessed} processed, ${thinkResult.knowledgeExtracted} knowledge`);
      },
    );
  };

  // Initial work is admitted asynchronously. A resource deferral schedules a
  // bounded retry instead of blocking readiness or disappearing for the boot.
  console.log('[memda] Running initial ingest...'); const _bootPostT0 = _perf.now();
  startRetriedBootJob(
    'ingest',
    'agent.initialIngest',
    () => runRuntimeJob('ingest', () => ingest.runOnce(adapters), {
      trigger: 'initial-ingest',
      timeoutMs: 120000,
      criticality: 'background',
    }),
    (ingestResult) => {
      console.log(`[memda] Initial ingest: ${ingestResult.memoriesIngested} memories`);
      if (ingestResult.memoriesIngested <= 0) return;
      telemetry.track('ingest', { memories: ingestResult.memoriesIngested, initial: true });
      telemetry.trackFunnelStep('first_ingest');
      startInitialThink();
    },
  );

  // --- Central Scheduler ---
  const schedulerDefaultWorkerTimeoutMs = clampTimeoutMs(
    process.env.MEMDA_SCHEDULER_WORKER_TIMEOUT_MS,
    120000
  );
  // Must sit ABOVE the longest execution any single jobs pass can hold, or
  // the scheduler terminates the runtime worker mid-run: a job may run a 240s
  // LLM chat inside a 300s skill window (SKILL.md timeout_ms), and a
  // terminated worker used to strand the row 'running' — silencing Slack
  // until the next daemon restart. Hierarchy: chat 240s < skill SIGTERM 300s
  // < this request boundary 420s. (This is the
  // `tasks` registration's budget, inherited by the ONE `jobs` job.)
  const schedulerJobsWorkerTimeoutMs = clampTimeoutMs(
    process.env.MEMDA_SCHEDULER_TASKS_WORKER_TIMEOUT_MS,
    420000
  );
  const schedulerStatePersistTimeoutMs = clampTimeoutMs(
    process.env.MEMDA_SCHEDULER_STATE_WORKER_TIMEOUT_MS,
    10000
  );
  const scheduler = new Scheduler({
    tickMs: 5000,
    pools: { llm: 2, embedding: 1, io: 3, task: 1, maintenance: 1, checkpoint: 1 },
    workerPool: runtimeWorkerPool,
    workerJobs: supportedSchedulerWorkerJobs(),
    defaultWorkerJobTimeoutMs: schedulerDefaultWorkerTimeoutMs,
    devNetworkJobNames: config.dev?.scheduler_network_jobs,
    closeWorkerPoolOnShutdown: true,
    shutdownTimeoutMs: 5000,
    persistStateBuffered: true,
    persistStateFlushMs: (() => {
      const n = Number(process.env.MEMDA_SCHEDULER_STATE_FLUSH_MS);
      return Number.isFinite(n) && n >= 0 ? Math.min(5000, Math.trunc(n)) : 500;
    })(),
    // Failure-alert: after 2 consecutive errors on a single job (with 1h
    // cooldown), write a Service Alert that the CTM Memda tab surfaces.
    // Borrowed from OpenClaw's resolveFailureAlert + emitFailureAlert
    // (src/cron/service/timer.ts:300-465).
    failureAlert: true,
    failureAlertBrain: brain,
    // Persistent job state — every completion writes to scheduler_job_state
    // and register() hydrates from there. Lets runMissedJobs() replay
    // anything whose nextEligibleAt fell while the daemon was down.
    // Borrowed from OpenClaw's cron store (src/cron/service/store.ts +
    // runMissedJobs in timer.ts:962-1040).
    persistJobState: true,
    persistBrain: brain,
    persistStateWriter: (states) => brainOwnerWorkerClient.upsertSchedulerJobStates(states, {
      timeoutMs: schedulerStatePersistTimeoutMs,
      bestEffort: true,
    }),
  });
  Scheduler.setInstance(scheduler);
  scheduler.on('tickError', (err) => {
    _writeCrashLog('SCHEDULER TICK ERROR', err);
    telemetry.trackError('scheduler', err);
  });
  // Heal-ladder rung 2: the scheduler emits this after two zombie
  // (systemic db-heavy admission-rejection) cycles in a row without
  // recovering — rung 1's recycleDbCapacity() didn't fix it. The scheduler
  // stays side-effect-free (see lib/scheduler.js _triggerZombieUnrecoverable);
  // only the daemon process itself exits, and only when it's actually the
  // supervised daemon — never in tests/embedders that construct a Scheduler
  // directly without setting MEMDA_PROCESS_ROLE=memda-daemon. CTM's
  // supervisor already exempts exit code 9 from backoff-forever as a
  // deliberate self-restart signal.
  scheduler.on('zombieUnrecoverable', (info) => {
    const err = new Error(
      `db-heavy dispatch capacity did not recover after ${info?.healCount || 0} heal cycle(s) `
      + `(rejections=${info?.rejects || 0}, window=${info?.windowMs || 0}ms)`
    );
    err.code = 'MEMDA_ZOMBIE_UNRECOVERABLE';
    _writeCrashLog('SCHEDULER ZOMBIE UNRECOVERABLE', err);
    try { telemetry.trackError('scheduler_zombie', err); } catch { /* expected: telemetry.trackError for the zombie event — telemetry is a side-channel; the crash log written on the previous line is the durable record */ }
    if (process.env.MEMDA_PROCESS_ROLE === 'memda-daemon') {
      console.error('[memda] zombie-heal: exiting for supervisor respawn (code 9)');
      process.exit(9);
    }
  });

  // Boot-time stagger: registered jobs share pools and dependencies. Without
  // explicit startDelayMs, every job fires on the first tick (5s after boot)
  // and races for the same pool slots. The values below spread the unstaggered
  // jobs across the first 35s of boot so each pool drains in priority order
  // without contention spikes. Staggers already specified on reflect are
  // preserved.
  scheduler.register({
    name: 'ingest',
    placement: 'any', // host-local ingest runs where the data lives (the iMessage adapter gates itself)
    // Derived from enabled poll adapters' manifests
    // (adapters/registry.js:ingestNetworkClass) — local-only dev still
    // ingests local sources (imessage) while enabled Slack keeps it external.
    networkClass: adapterRegistry.ingestNetworkClass(config),
    run: () => ingest.runOnce(adapters),
    intervalMs: clampInterval(config.intervals?.ingest_ms, 60000),
    pool: 'io',
    lane: 0,
    priority: 1,
    workerFallbackLocal: false,
    startDelayMs: 2000,
    onResult: (r) => {
      if (r.memoriesIngested > 0) console.log(`[memda] Ingested ${r.memoriesIngested} memories`);
    },
    onError: (err) => {
      console.error('[memda] Ingest error:', err.message);
      telemetry.trackError('ingest', err);
    },
  });

  // Pull CTM's conversation change feed into the
  // projection; it is the only way coding-session text reaches the brain.
  scheduler.register({
    name: 'conversation-subscriber',
    placement: 'any', // Pulls CTM's own conversation feed — host-local
    networkClass: 'local',
    run: () => require('./memory/conversation-subscriber').runConversationSubscriberOnce({ brain }),
    intervalMs: clampInterval(config.intervals?.conversation_subscriber_ms, 30 * 1000),
    pool: 'io',
    lane: 2,
    priority: 8,
    restartCatchupPolicy: 'defer',
    startDelayMs: 20000,
    workerFallbackLocal: false,
  });

  // Plugin-registered jobs ride this same scheduler.
  require('./lib/plugin-jobs').registerPluginJobs(scheduler);

  // The memory maintenance jobs
  // (`memory-consolidation` + the new daily `note-maintenance`) register together, in this position —
  // after conversation-subscriber and before `think`. They live in memory/memory-jobs.js because main is
  // at its function-size ceiling; same descriptors, same order, same arguments.
  require('./memory/memory-jobs').registerMemoryJobs({ scheduler, runIfHome, config, telemetry, brain });

  scheduler.register({
    name: 'think',
    placement: 'any', // extraction of locally ingested pending memories runs everywhere (think gates only its derived steps)
    networkClass: 'llm',
    // Think's model calls stop 15 s before the job request deadline. A worker run reads that deadline
    // from its runtime execution context; this in-process run (no worker pool) is bounded by the same constant.
    // "no eligible provider route" is a state — the tick returns a skip, not an error.
    run: () => think.runOnce({ requestBudgetMs: schedulerDefaultWorkerTimeoutMs }).catch(skipOnNoEligibleRoute),
    intervalMs: clampInterval(config.intervals?.think_ms, 120000),
    pool: 'llm',
    lane: 0,
    priority: 2,
    workerFallbackLocal: false,
    startDelayMs: 5000,
    dependsOn: ['ingest', 'conversation-subscriber'],
    cascadeFrom: ['ingest', 'conversation-subscriber'],
    cascadeCheck: (r) => (r.memoriesIngested > 0) || (r.applied > 0),
    onResult: (r) => {
      if (r.knowledgeExtracted > 0) console.log(`[memda] Extracted ${r.knowledgeExtracted} knowledge entries`);
      // An idle tick (nothing processed, nothing extracted) — or a skip — sends no think event.
      if (r.memoriesProcessed > 0 || r.knowledgeExtracted > 0) telemetry.track('think', { processed: r.memoriesProcessed, knowledge: r.knowledgeExtracted });
    },
    onError: (err) => {
      if (noEligibleRouteSkip(err)) return; // A state, reported once per transition by the LLM client
      console.error('[memda] Think error:', err.message);
      telemetry.trackError('think', err);
    },
  });

  scheduler.register({
    name: 'jobs',
    placement: 'any', // the engine gates derived action_kinds itself; builtin jobs run everywhere
    networkClass: 'llm',
    // ONE scheduler job over the jobs/job_runs
    // records, replacing the `tasks` and `skills` registrations. runDueJobs
    // asks jobs/job-dispatch-decision.js — the ONE failure policy (backoff,
    // probes, auto-pause) — which job to run, and runs at most one per tick.
    run: () => runDueJobs(),
    intervalMs: clampInterval(config.intervals?.tasks_ms, 30000),
    // Jobs often do external sync or script work. Keep them off the
    // foreground LLM pool so a blocked Calendar/Gmail/Slack job cannot
    // queue thinking work behind it. Pool/lane/priority/
    // startDelay/workerTimeout are the `tasks` registration's.
    pool: 'task',
    lane: 1,
    priority: 4,
    startDelayMs: 8000,
    workerTimeoutMs: schedulerJobsWorkerTimeoutMs,
    workerFallbackLocal: false,
    onResult: (r) => {
      if (r && r.ran > 0) {
        console.log(`[memda] Jobs: ${r.ran} run`);
        telemetry.track('job_run', { ran: r.ran });
      }
    },
    onError: (err) => {
      console.error('[memda] Jobs error:', err.message);
      telemetry.trackError('jobs', err);
    },
  });

  scheduler.register({
    name: 'reflect',
    placement: 'home', // rewrites entities from every node's rows (LWW churn) — derivation home only
    networkClass: 'llm',
    run: () => runIfHome('reflect', () => reflect.runOnce().catch(skipOnNoEligibleRoute)), // Skip, not error
    intervalMs: clampInterval(config.intervals?.reflect_ms, 3600000),
    pool: 'llm_background',
    lane: 2,
    priority: 7,
    restartCatchupPolicy: 'defer',
    dependsOn: ['think'],
    startDelayMs: 30000,
    onResult: (r) => {
      if (r?.skipped === 'no_eligible_provider_route') return; // A skipped tick is not a reflect run
      if (r.summaryGenerated) console.log('[memda] Daily summary generated');
      telemetry.track('reflect', { summary: r.summaryGenerated ? 1 : 0 });
    },
    onError: (err) => {
      if (noEligibleRouteSkip(err)) return; // A state, reported once per transition by the LLM client
      console.error('[memda] Reflect error:', err.message);
      telemetry.trackError('reflect', err);
    },
  });

  require('./memory/writing-pairs').registerWritingPairsJob({ scheduler, runIfHome, deps: { scanAcceptedFinals: require('./memory/accepted-finals').scanAcceptedFinals } }); // weekly pair-store build
  scheduler.register({
    name: 'backfill',
    placement: 'any', // host-local backfill over this node's own rows (embeddings are derived per node, id-stable)
    // Calls embeddings.batchComputeEmbeddings, which routes to whatever
    // embedding provider is configured — MAY hit a remote provider, not
    // guaranteed local-Ollama.
    networkClass: 'external',
    run: () => require('./loops/backfill-job').runBackfillJob(),
    intervalMs: 30000,
    pool: 'embedding',
    lane: 2,
    priority: 9,
    restartCatchupPolicy: 'defer',
    startDelayMs: 35000,
    timeoutMs: 90000,
    onError: (err) => {
      console.error('[memda] Backfill error:', err.message);
      telemetry.trackError('backfill', err);
    },
  });

  // Daily brain backup. A scheduler job (NOT run at boot) so it stays off the port-bind/MCP-
  // readiness path; it runs HOURLY as an idempotent check — ensureDailyBackup() sweeps stranded
  // temps, then no-ops while today's backup exists — with a 15-min ceiling (see workerTimeoutMs).
  scheduler.register({
    name: 'daily-backup',
    placement: 'any', // local sqlite file copy only — every node backs up its own brain file
    networkClass: 'local', // local sqlite file copy only
    run: async () => {
      const r = await brain.ensureDailyBackup();
      if (r && r.created) console.log(`[memda] Daily backup: ${r.backupName}`);
      return r;
    },
    intervalMs: 60 * 60 * 1000, // hourly idempotent check (was 24 h)
    workerTimeoutMs: 900000, // 15-min ceiling (was the 120000 default) — matches CTM: packages/ctm/lib/online-backup-worker-client.js:19
    pool: 'maintenance',
    lane: 2,
    priority: 11,
    restartCatchupPolicy: 'defer',
    startDelayMs: 185000, // just after 3min — well off the boot/readiness path and unique in the IO pool
    onError: (err) => {
      console.error('[memda] Daily backup error:', err.message);
      telemetry.trackError('daily-backup', err);
    },
  });

  // WAL checkpoint ownership stays in the owner process. Periodic work is
  // PASSIVE; TRUNCATE is reserved for an explicitly verified quiet window.
  //
  // Each run measures the -wal file and alarms past MEMDA_WAL_ALARM_BYTES (default
  // 256MB) — PASSIVE only checkpoints the prefix no reader still needs, so a pinned WAL (an
  // orphan reader holding a long-lived snapshot) can keep growing forever under PASSIVE
  // alone. No system-wide idle/quiet signal exists yet (scheduler jobs don't expose one), so
  // "quiet" here is the documented fallback: 2 consecutive over-threshold PASSIVE runs. The
  // owner worker's own authorizeCheckpoint() (lib/sqlite-checkpoint-policy.js) independently
  // re-verifies its write queue is empty before actually running TRUNCATE — this job's
  // `verifiedQuiet: true` is only its half of that gate.
  let lastPlannerOptimizeAt = 0;
  let walOverThresholdStreak = 0;
  scheduler.register({
    name: 'wal-checkpoint',
    placement: 'any', // host-local WAL hygiene for this node's own file
    networkClass: 'local', // local sqlite WAL checkpoint/planner-optimize only
    worker: false,
    workerHeavy: false,
    executionClass: 'constant-time-control',
    run: async () => {
      if (Date.now() - lastPlannerOptimizeAt >= 6 * 60 * 60 * 1000) {
        await brainOwnerWorkerClient.optimizePlanner({ timeoutMs: 30000 });
        lastPlannerOptimizeAt = Date.now();
      }
      const result = await brainOwnerWorkerClient.checkpointWal('PASSIVE', { timeoutMs: 30000 });
      const row = Array.isArray(result?.rows) ? result.rows[0] : null;

      const walGuard = require('./lib/wal-checkpoint-guard');
      const walBytes = walGuard.measureWalBytes(brain.getDbPath());
      const alarmBytes = walGuard.walAlarmBytesFromEnv();
      // Cache this run's measurement so /healthz can surface it (golden-four
      // wal_bytes signal) without a second stat of the -wal file.
      walGuard.setLastMeasurement({ walBytes, alarmBytes, overThreshold: walBytes > alarmBytes });
      const { overThreshold, nextStreak, shouldEscalate } = walGuard.evaluateWalGuard({
        walBytes,
        alarmBytes,
        streak: walOverThresholdStreak,
      });
      walOverThresholdStreak = nextStreak;
      let escalation = null;

      if (overThreshold) {
        console.warn(`[wal-checkpoint] WAL size ${walBytes} bytes exceeds alarm threshold ${alarmBytes} bytes (streak=${walOverThresholdStreak})`);
        try {
          brain.appendRuntimeEvent({
            source: 'memda.wal-checkpoint',
            event_type: 'wal_size_alarm',
            status: 'warning',
            summary: `WAL size ${walBytes} bytes exceeds alarm threshold ${alarmBytes} bytes`,
            metrics: { wal_bytes: walBytes, alarm_bytes: alarmBytes, streak: walOverThresholdStreak },
          });
        } catch (e) {
          console.warn('[wal-checkpoint] could not append wal_size_alarm runtime event:', e.message);
        }

        if (shouldEscalate) {
          try {
            const truncResult = await brainOwnerWorkerClient.checkpointWal('TRUNCATE', {
              timeoutMs: 30000,
              verifiedQuiet: true,
            });
            const tRow = Array.isArray(truncResult?.rows) ? truncResult.rows[0] : null;
            console.warn(`[wal-checkpoint] TRUNCATE escalation ok: busy=${tRow?.busy ?? 'null'} log=${tRow?.log ?? 'null'} checkpointed=${tRow?.checkpointed ?? 'null'}`);
            escalation = { attempted: true, ok: true, busy: tRow?.busy ?? null, log: tRow?.log ?? null, checkpointed: tRow?.checkpointed ?? null };
            try {
              brain.appendRuntimeEvent({
                source: 'memda.wal-checkpoint',
                event_type: 'wal_checkpoint_escalation',
                status: 'ok',
                summary: `TRUNCATE checkpoint succeeded after ${walBytes} bytes over threshold`,
                metrics: { wal_bytes: walBytes, alarm_bytes: alarmBytes },
              });
            } catch { /* expected: appendRuntimeEvent of the TRUNCATE-checkpoint outcome — the ledger insert fails under the same SQLITE_BUSY that triggered the escalation; the console.warn above already carries the outcome */ }
          } catch (err) {
            console.warn('[wal-checkpoint] TRUNCATE escalation failed:', err.message);
            escalation = { attempted: true, ok: false, error: err.message };
            try {
              brain.appendRuntimeEvent({
                source: 'memda.wal-checkpoint',
                event_type: 'wal_checkpoint_escalation',
                status: 'error',
                summary: `TRUNCATE checkpoint failed: ${err.message}`,
                metrics: { wal_bytes: walBytes, alarm_bytes: alarmBytes },
              });
            } catch { /* expected: appendRuntimeEvent of the TRUNCATE-checkpoint failure — the ledger insert fails under the same SQLITE_BUSY that failed the checkpoint; the console.warn above already carries err.message */ }
          }
          // Reset regardless of outcome — avoids retrying TRUNCATE every 5min if a busy
          // window persists; the alarm keeps firing each run until the WAL actually drops.
          walOverThresholdStreak = 0;
        }
      }

      return {
        ok: true,
        busy: row?.busy ?? null,
        log: row?.log ?? null,
        checkpointed: row?.checkpointed ?? null,
        walBytes,
        alarmBytes,
        overThreshold,
        escalation,
      };
    },
    intervalMs: clampInterval(config.intervals?.wal_checkpoint_ms, 5 * 60 * 1000),
    // Own pool: this main-thread job only awaits short owner RPCs, so a long daily-backup /
    // brain-retention / model-facts-sync run in the size-1 `maintenance` pool must not block it.
    pool: 'checkpoint',
    lane: 2,
    priority: 12,
    restartCatchupPolicy: 'skip',
    startDelayMs: 150000,
    onError: (err) => console.warn('[wal-checkpoint] Error:', err.message),
  });

  // Brain retention: prune unbounded tables + orphan embeddings. Daily; each prune is its own
  // short brain-owner op (the writer is never held for the whole sweep), age-gated + batched.
  scheduler.register({
    name: 'brain-retention',
    placement: 'any', // local table pruning only — each node prunes its own file
    networkClass: 'local', // local table pruning only
    run: async () => await brain.brainRetentionJob(require('./loops/brain-write').brainWrite),
    intervalMs: 24 * 60 * 60 * 1000,
    pool: 'maintenance',
    lane: 2,
    priority: 11,
    restartCatchupPolicy: 'defer',
    startDelayMs: 90000,
    onResult: (r) => {
      const nonZero = Object.entries(r || {}).filter(([, v]) => typeof v === 'number' && v > 0);
      if (nonZero.length) console.log('[memda] Retention pruned: ' + nonZero.map(([k, v]) => `${k}=${v}`).join(', '));
      const failed = Object.entries(r || {}).filter(([, v]) => typeof v === 'string' && v.startsWith('err:'));
      if (failed.length) console.warn('[memda] Retention FAILED: ' + failed.map(([k, v]) => `${k}=${v}`).join(', '));
    },
    onError: (err) => console.error('[brain-retention] Error:', err.message),
  });

  // Give every pre-existing replicated row a v2 clock, one bounded
  // owner page (2,000 rows) per tick; a no-op once the kv cursor says done. Never boot work.
  scheduler.register({
    name: 'brain-clock-seed',
    placement: 'any', // This node's own pre-existing rows need their v2 clock locally
    networkClass: 'local',
    worker: false,
    workerHeavy: false,
    executionClass: 'constant-time-control',
    run: async () => {
      const state = require('./brain/brain-sync-store').clockSeedState(brain.getDb());
      if (state && state.done) return { skipped: true, reason: 'done' };
      return require('./loops/brain-write').brainWrite('brainSyncClockSeed', { limit: 2000 });
    },
    intervalMs: 5000,
    pool: 'maintenance',
    lane: 2,
    priority: 11,
    startDelayMs: 60000,
    onError: (err) => console.error('[brain-clock-seed] Error:', err.message),
  });

  // Drive the join import one bounded page per tick, only while a join
  // is in flight (verifying/importing). A no-op otherwise — a machine that never joins pays
  // nothing but the kv read. Same owner-routed seam as brain-clock-seed: the job's handle is
  // read-only, so the page (four replicated tables + their clock rows, sentinel on) runs on the
  // owner's write connection. The kv cursor makes a killed import resume without duplicates.
  scheduler.register({
    name: 'brain-join-import',
    placement: 'any', // the imported rows land on THIS member's own brain
    networkClass: 'local',
    worker: false,
    workerHeavy: false,
    executionClass: 'constant-time-control',
    run: async () => {
      const state = require('./brain/brain-join').joinStatus(brain.getDb());
      if (!state || state.state === 'none' || state.state === 'done' || state.state === 'failed') {
        return { skipped: true, reason: (state && state.state) || 'none' };
      }
      return require('./loops/brain-write').brainWrite('brainSyncV2JoinStep', { limit: 5000 });
    },
    intervalMs: 2000,
    pool: 'maintenance',
    lane: 2,
    priority: 11,
    startDelayMs: 75000,
    onError: (err) => console.error('[brain-join-import] Error:', err.message),
  });

  // Model facts sync daemon fallback. LiteLLM supplies broad provider context-
  // window/cost FACTS into model_facts ONLY — this job
  // replaced the old pricing-sync skill (which
  // wrote straight into model_registry route rows).
  scheduler.register({
    name: 'model-facts-sync',
    placement: 'any', // The facts catalog is shared, the write is idempotent per node
    networkClass: 'external', // fetches the LiteLLM facts catalog
    run: async () => {
      const sync = require('./skills/_bundled/model-facts-sync/run');
      return sync.syncModelFacts();
    },
    intervalMs: 24 * 60 * 60 * 1000,
    pool: 'maintenance',
    lane: 2,
    priority: 10,
    restartCatchupPolicy: 'defer',
    startDelayMs: 190000,
    // A skill has no schedule, so no skill row can own or veto this cadence;
    // the env switch is the only off switch.
    shouldRun: () => process.env.MEMDA_MODEL_FACTS_SYNC !== '0',
    onResult: (r) => {
      if (!r) return;
      require('./lib/model-facts').recordModelFactsSyncOutcome(brain, { ok: true });
      if (Number(r.upserted || 0) > 0) console.log(`[model-facts-sync] ${r.upserted} upserted, ${r.unchanged || 0} unchanged`);
    },
    onError: (err) => {
      require('./lib/model-facts').recordModelFactsSyncOutcome(brain, { ok: false, error: err });
      console.error('[model-facts-sync] Error:', err.message);
    },
  });

  // The connections probe — ONE job over the
  // five integration kinds. It asks Slack, Google, GitHub and the MCP gateway what they
  // currently are and reports through the `connections` record, which is the single
  // authority the Connections page, jobs/job-runner.js and
  // runtime/live-capabilities.js read. The normal path is the scheduler worker
  // (lib/scheduler-worker-jobs.js `case 'connections'`); this local run is the
  // main-thread fallback and keeps the same split — providers here, the record
  // write through the brain owner.
  scheduler.register({
    name: 'connections',
    placement: 'any', // Probes THIS machine's credential surface and writes its own record
    networkClass: 'external', // Slack auth.test + the gateway /_status
    run: () => runConnectionProbe(),
    intervalMs: 300000, // 5 min
    pool: 'maintenance',
    lane: 2,
    priority: 10,
    restartCatchupPolicy: 'defer',
    startDelayMs: 15000,
    onResult: (r) => {
      const rows = Array.isArray(r) ? r : [];
      const off = rows.filter((row) => row && row.state !== 'ok');
      if (off.length) console.log(`[connections] ${off.map((row) => `${row.kind}=${row.state}`).join(', ')}`);
    },
    onError: (err) => console.error('[connections] Error:', err.message),
  });

  // Telemetry cleanup (daily). Destructive cleanup is opt-in via
  // MEMDA_TELEMETRY_CLEANUP_ENABLED=1; otherwise the scheduled job records a
  // dry-run so operators can inspect candidate counts before enabling it.
  scheduler.register({
    name: 'telemetry:cleanup',
    placement: 'any', // local telemetry-DB row deletes/redactions on this node's own store
    networkClass: 'local', // local telemetry-DB row deletes/redactions only, no outbound sends
    run: async () => {
      const { runTelemetryCleanup, isTelemetryCleanupLive } = require('./api-memda');
      const live = isTelemetryCleanupLive();
      return runTelemetryCleanup({
        dryRun: !live,
        confirm: live ? 'delete' : '',
        source: 'scheduler',
      });
    },
    intervalMs: 24 * 60 * 60 * 1000,
    pool: 'maintenance',
    lane: 2,
    priority: 10,
    restartCatchupPolicy: 'defer',
    startDelayMs: 295000,
    shouldRun: () => process.env.MEMDA_TELEMETRY_SERVER === '1',
    onResult: (r) => {
      const changed = r?.changed || {};
      const deleted = changed.raw_events_deleted || 0;
      const redacted = changed.feedback_reports_redacted || 0;
      if (r?.dry_run) {
        const candidates = r?.candidates?.raw_events_delete || 0;
        if (candidates > 0) console.log(`[telemetry] Cleanup dry-run found ${candidates} raw event candidate(s)`);
      } else if (deleted > 0 || redacted > 0) {
        console.log(`[telemetry] Cleanup deleted ${deleted} raw event(s), redacted ${redacted} feedback report(s)`);
      }
    },
    onError: (err) => console.error('[telemetry] Cleanup error:', err.message),
  });

  // Weekly coding-agent benchmark suite
  scheduler.register({
    name: 'agent-benchmark',
    placement: 'any', // opt-in per-machine evaluation (heavyEvalJobsEnabled), writes only its own results
    networkClass: 'llm',
    run: async () => {
      const { runAgentBenchmarkSuite, detectRegressions, resolveModelName } = require('./runtime/evaluation/agent-runner');
      const { runAgentLoop } = require('./coding-orchestrator');

      const result = await runAgentBenchmarkSuite({
        brain,
        runAgentLoop,
        model: resolveModelName(),
        timeoutMs: 120000,
      });

      if (result.completed > 0) {
        console.log(`[agent-bench] Ran ${result.completed}/${result.totalBenchmarks} benchmarks, avg score: ${result.avgScore.toFixed(3)}`);

        const regressions = detectRegressions(brain, result.results);
        if (regressions.length > 0) {
          console.warn(`[agent-bench] ${regressions.length} regressions detected:`, regressions.map(r => `${r.benchmarkId}: ${r.dropPct}% drop`).join(', '));
        }
      }

      return result;
    },
    intervalMs: 7 * 24 * 60 * 60 * 1000, // Weekly
    pool: 'llm_background',
    lane: 2,
    priority: 10,
    restartCatchupPolicy: 'defer',
    startDelayMs: 300000, // 5min delay on startup
    shouldRun: () => {
      if (!heavyEvalJobsEnabled()) return false;
      // Only run if we have coding-agent benchmarks. Go through the common
      // catalog owner so this agrees with what the run itself loads (reviewed
      // public seeds + this machine's generated private additions).
      try {
        const { loadBenchmarkSuite } = require('./runtime/evaluation/benchmarks');
        return loadBenchmarkSuite('coding-agent').prompts.length > 0;
      } catch (err) {
        // A malformed generated catalog must be reported, not silently read as
        // "no coding-agent benchmarks exist".
        console.warn('[agent-bench] coding-agent catalog unavailable:', err.message);
        return false;
      }
    },
    onError: (err) => console.error('[agent-bench] Error:', err.message),
  });

  // Weekly full evaluation loop (benchmarks + regressions + mining + promotions + aggregation)
  scheduler.register({
    name: 'weekly-eval-loop',
    placement: 'any', // opt-in per-machine evaluation loop (Sundays, heavyEvalJobsEnabled)
    networkClass: 'llm',
    run: async () => {
      const { run: runWeeklyEval } = require('./runtime/evaluation/weekly-eval-loop');
      const { runAgentLoop } = require('./coding-orchestrator');
      const summary = await runWeeklyEval(brain, { runAgentLoop });
      const errors = summary.steps.filter(s => s.status === 'error');
      if (errors.length > 0) {
        console.warn(`[weekly-eval] ${errors.length} steps had errors:`, errors.map(e => `${e.name}: ${e.detail}`).join('; '));
      }
      console.log(`[weekly-eval] Completed: ${summary.steps.filter(s => s.status === 'completed').length}/${summary.steps.length} steps`);
      if (summary.regressions.length > 0) {
        console.warn(`[weekly-eval] ${summary.regressions.length} regressions detected`);
      }
      return summary;
    },
    intervalMs: 7 * 24 * 60 * 60 * 1000, // Weekly
    pool: 'llm_background',
    lane: 2,
    priority: 5,
    restartCatchupPolicy: 'defer',
    startDelayMs: 600000, // 10min delay on startup
    shouldRun: () => {
      // Heavy eval loops are opt-in; when enabled, run on Sundays only.
      return heavyEvalJobsEnabled() && new Date().getDay() === 0;
    },
    onError: (err) => console.error('[weekly-eval] Error:', err.message),
  });

  // Lead-cost routing: the daily rules probe. The outcome stream alone cannot move
  // an off explore cell -- the 7-day probe window needs elapsed time -- so one job per day runs
  // the evaluator over every explore cell. The write crosses to the brain owner through
  // runRuntimeJob (the $MEMDA_OWNER path), the same shape as the sibling daily brain jobs; there
  // is no day-of-week gate because the evaluator owns its own timing.
  scheduler.register({
    name: 'helper-rules-probe',
    placement: 'any', // local sqlite read + one owner-path write on this node's own outcome stream
    networkClass: 'local', // local sqlite read + one owner-path write, no provider call
    run: async () => runRuntimeJob(
      'helper-rules-probe',
      () => require('./loops/brain-write').brainWrite('helperRulesDailyTick'),
    ),
    intervalMs: 24 * 60 * 60 * 1000, // daily
    pool: 'maintenance',
    lane: 2,
    priority: 11,
    restartCatchupPolicy: 'defer',
    startDelayMs: 240000, // 4min — well off the boot/readiness path and unique in the maintenance pool
    onError: (err) => console.error('[helper-rules-probe] Error:', err.message),
  });

  // Note: session mining runs inside weekly-eval-loop (step 3), no separate scheduler needed.

  const _bootPostRegisterT = _perf.now();
  // Initial backfill integrity check
  try {
    const backfill = require('./loops/backfill');
    backfill.bootCheck().then((progress) => {
      if (!progress.done) console.log(`[memda] Backfill pending: ${progress.unclassified} unclassified, ${progress.unembedded} unembedded`);
    }, (err) => console.warn(`[backfill] boot check failed: ${err?.message}`));
  } catch (err) {
    // This used to be a bare `catch {}` — a failing integrity check
    // vanished with no signal anywhere. Still non-fatal (boot must not die
    // on this), but now REPORT instead of swallowing.
    console.warn('[boot] backfill integrity check failed:', err?.message);
    try {
      getIncidentLog().recordDeduplicated({
        type: 'boot_integrity_check_failed',
        message: err?.message,
      }, { fingerprint: 'boot_integrity_check_failed' });
    } catch { /* expected: incident log unavailable this early is acceptable */ }
  }

  // Fail closed if a retired coding-transcript parser is registered again.
  require('./memory/retired-parser-assertion').assertRetiredParsersAbsent({ adapterRegistry, scheduler, brain });

  const eventBus = require('./events/event-bus');

  // Boot phase — read ~/.memda/BOOT.md and fire ONE LLM turn that follows
  // its instructions. Best-effort; never crashes the daemon. Borrowed from
  // OpenClaw's gateway/boot.ts. Runs BEFORE scheduler.start() so the user's
  // contract is honored before the recurring loops fire.
  const bootCheckOp = runtimeHealth.beginOperation('agent.bootCheck');
  try {
    const { runBootCheck } = require('./loops/boot');
    const bootResult = await runBootCheck();
    if (bootResult.status === 'ran') {
      console.log(`[memda] BOOT.md ran (latency ${bootResult.latencyMs}ms, ack=${bootResult.acknowledged})`);
      telemetry.track('boot_check', { status: 'ran', latency_ms: bootResult.latencyMs, ack: bootResult.acknowledged ? 1 : 0 });
    } else if (bootResult.status === 'missing') {
      // No BOOT.md — silent, this is the default state.
      telemetry.track('boot_check', { status: 'missing' });
    } else if (bootResult.status === 'empty') {
      console.log(`[memda] BOOT.md is empty (${bootResult.file_status}) — skipping boot LLM call`);
      telemetry.track('boot_check', { status: bootResult.file_status });
    } else {
      console.warn(`[memda] BOOT.md run failed: ${bootResult.reason}${bootResult.error ? ' — ' + bootResult.error : ''}`);
      telemetry.track('boot_check', { status: 'failed', reason: bootResult.reason });
    }
    bootCheckOp.end({ ok: bootResult.status !== 'failed', meta: { status: bootResult.status || 'unknown' } });
  } catch (e) {
    bootCheckOp.end({ ok: false, error: e });
    console.error('[memda] BOOT.md run threw (non-fatal):', e.message);
    telemetry.trackError('boot_check', e);
  }

  // Start the scheduler before restart catch-up. Missed-job replay is useful,
  // but it must never be startup-critical or block the daemon from serving
  // chat/MCP requests after a restart.
  const _bootPostPreStartT = _perf.now(); scheduler.start();

  // Sustained REAL host
  // memory pressure unloads resident local (ollama) models. Reuses the existing
  // lib/host-pressure.js sampler (already running on its own unref'd 15s timer via
  // getHostPressureSampler().start() inside resource-governor's setup) rather than adding
  // a second sampler — this poll just reads its cached snapshot and feeds it to the
  // pressure unloader's own consecutive-sample latch.
  try {
    const { getHostPressureSampler } = require('./lib/host-pressure');
    const { createPressureUnloader } = require('./lib/local-model-policy');
    const { createOllamaProvider, isLocalCallInFlight } = require('./llm/ollama');
    const ollamaProvider = createOllamaProvider({});
    const pressureUnloader = createPressureUnloader({
      isLocalCallInFlight,
      unloadAll: () => ollamaProvider.unloadAll(),
    });
    const sampler = getHostPressureSampler().start();
    const pressureUnloadTimer = setInterval(() => {
      pressureUnloader.onPressureSample(sampler.getHostPressure());
    }, 60000);
    pressureUnloadTimer.unref?.();
  } catch (err) {
    console.warn('[memda] pressure unloader wiring failed (non-fatal):', err?.message);
  }

  // Restart catch-up — replay only small foreground jobs immediately; defer
  // expensive eval/maintenance work and persist that decision to the
  // runtime work-item queue for observability. This keeps the main process
  // responsive even after long downtime with many missed jobs.
  setTimeout(() => {
    (async () => {
      const restartCatchupOp = runtimeHealth.beginOperation('agent.restartCatchup');
      try {
        const catchup = await scheduler.runMissedJobs({
          nonBlocking: true,
          max: restartCatchupMax(),
          staggerMs: 0,
          maxWorkMs: 5000,
          deferDelayMs: 120000,
          enqueueWorkItem: brain.enqueueRuntimeWorkItem,
        });
        if (catchup.ran > 0 || catchup.deferred > 0) {
          console.log(
            `[memda] Restart catch-up: dispatched ${catchup.ran}, deferred ${catchup.deferred}`
          );
          telemetry.track('restart_catchup', {
            ran: catchup.ran,
            deferred: catchup.deferred,
            non_blocking: 1,
          });
        }
        restartCatchupOp.end({
          ok: true,
          meta: { ran: catchup.ran || 0, deferred: catchup.deferred || 0, non_blocking: 1 },
        });
      } catch (e) {
        restartCatchupOp.end({ ok: false, error: e });
        console.warn('[memda] runMissedJobs threw (non-fatal):', e.message);
      }
    })().catch((e) => console.warn('[memda] Restart catch-up failed (non-fatal):', e.message));
  }, 1000).unref?.();

  // Hot-reload config on file changes
  const { ConfigWatcher } = require('./lib/config-watcher');
  const configWatcher = new ConfigWatcher();
  configWatcher.start();

  configWatcher.on('intervals', (intervals) => {
    const updates = {
      ingest: intervals.ingest_ms,
      think: intervals.think_ms,
      tasks: intervals.tasks_ms,
      skills: intervals.skills_ms,
      reflect: intervals.reflect_ms,
    };
    for (const [name, ms] of Object.entries(updates)) {
      if (ms && scheduler.hasJob(name)) {
        scheduler.updateInterval(name, clampInterval(ms, 60000));
      }
    }
    console.log('[memda] Intervals updated from config');
  });

  console.log(`[boot-post] schedulerRegisterMs=${Math.round(_bootPostRegisterT - _bootPostT0)} preStartMs=${Math.round(_bootPostPreStartT - _bootPostRegisterT)} totalMs=${Math.round(_bootPostPreStartT - _bootPostT0)}`);
  const jobNames = [...scheduler._jobs.keys()];
  console.log(`[memda] Scheduler started with ${jobNames.length} jobs: ${jobNames.join(', ')}`);
  console.log('[memda] Press Ctrl+C to stop.');

  // Graceful shutdown
  //
  // The overall force-exit deadline used to be a flat 5000ms —
  // comfortably shorter than the sum of the drain stages below, which can
  // legitimately need ~19s (scheduler stop alone can be slow). Every graceful
  // shutdown therefore became a hard kill mid-drain, risking exactly the
  // phantom/lock states this shutdown design defends against. MEMDA_SHUTDOWN_DEADLINE_MS
  // (default 15000, clamped [5000,120000] — see lib/teardown-stages.js) fixes
  // the overall budget; each stage below additionally races its OWN
  // proportional sub-budget via runShutdownStages() so a single hung stage
  // can't eat the whole window — a timed-out stage is logged and the runner
  // moves on to the next one instead of hanging.
  const { resolveShutdownDeadlineMs, runShutdownStages } = require('./lib/teardown-stages');
  // Record which signal is driving this shutdown BEFORE any
  // drain stage runs, so the supervisor can tell an external SIGTERM/SIGINT
  // apart from an actual crash (see memda-supervisor.js's classifyExit). Node
  // passes the signal name ('SIGINT'/'SIGTERM') as this handler's first arg
  // (nodejs.org/api/process.html#signal-events); self-initiated exits
  // (process.exit(75)/(9), main().catch's exit(1)) never go through this
  // handler, so they never write a reason file.
  const { writeShutdownReason } = require('./lib/shutdown-reason');
  const { defaultLiveDataDir } = require('./lib/boot-preflight');
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    srv.$set('shuttingDown', true);
    if (typeof signal === 'string') {
      writeShutdownReason({ pid: process.pid, signal, at: new Date().toISOString() }, defaultLiveDataDir(process.env));
    }
    console.log(`\n[memda] Shutting down (signal=${signal || 'none'} pid=${process.pid})...`);
    // Readiness must flip off FIRST, before any drain stage runs, so
    // /healthz (server.js) reports "going away" the instant SIGTERM/SIGINT
    // lands rather than only after the (now up-to-15s) drains below finish.
    try { markShuttingDown(); } catch { /* expected: readiness flip must not block the drain stages below even if it throws */ }
    // Detach synchronously so a gateway killed by the cgroup sweep is never re-forked.
    try { getMcpGatewayClient().detachForShutdown(); }
    catch (e) { console.error('[memda] gateway detach failed:', e && e.message); /* REPORT: shutdown continues */ }

    mcpUsageShutdown.begin(); // Synchronous pause for the whole shutdown
    const deadlineMs = resolveShutdownDeadlineMs(process.env);
    const forceTimer = setTimeout(() => {
      console.error(`[memda] Shutdown timed out after ${deadlineMs}ms — force exiting`);
      // exit 0: the shutdown deadline was hit and we're forcing the process
      // down. This is NOT what keeps the supervisor's crash-restart counter
      // (memda-supervisor.js crashStreak) from advancing — the exit code has
      // no special meaning to it beyond codes 75 (storage migration) and 9
      // (self-detected wedge), which are exempt as deliberate self-restarts.
      // What actually suppresses the counter here is that this shutdown was
      // triggered by SIGTERM/SIGINT from a supervisor-initiated kill (stop/
      // restart/recovery), which the supervisor already knows about and
      // never counts as a crash.
      process.exit(0);
    }, deadlineMs);
    forceTimer.unref(); // don't keep process alive for the timer itself

    // Per-stage budgets are PROPORTIONAL fractions of deadlineMs (not fixed
    // ms) so they scale with MEMDA_SHUTDOWN_DEADLINE_MS at any clamped value.
    // Fractions sum to 0.80, leaving 20% headroom before the force timer
    // above would fire on a well-behaved run:
    //   scheduler        0.25 — scheduler.shutdown() is the stage that has
    //                           historically been slow enough on its own to
    //                           need close to the old flat 5s budget.
    //   channels         0.20 — channel/adapter/Slack socket-mode stop.
    //   telemetry_flush  0.08 — HTTP drain, final MCP usage stop, telemetry, MCP client.
    //   pool_drain       0.20 — brain write-queue drain, action-memory
    //                           writer, journal retry consumer, event-loop
    //                           watchdog, credential snapshot, CPU profiler,
    //                           incident log, API snapshot publisher, and
    //                           the read/owner DB worker-pool clients.
    //   brain_close      0.07 — brain.closeDb() (HTTP admission is already closed).
    const stages = [
      {
        name: 'scheduler',
        budgetMs: Math.round(deadlineMs * 0.25),
        run: async () => {
          // NOTE: the liveness heartbeat deliberately keeps beating through
          // every drain stage — a gracefully-draining daemon is ALIVE, and
          // stopping the heartbeat here would let a supervisor liveness check
          // race the drain with a heartbeat_stale kill (masked today by the
          // 90s stale threshold, but real if the shutdown deadline is raised).
          // It stops in brain_close, immediately before the process exits.
          await scheduler.shutdown();
          try { configWatcher.stop(); } catch { /* expected: config watcher teardown failing must not abort the rest of this shutdown stage */ }
          try { eventBus.removeAllListeners(); } catch { /* expected: listener cleanup failing is unobservable to callers and must not abort shutdown */ }
        },
      },
      {
        name: 'channels',
        budgetMs: Math.round(deadlineMs * 0.20),
        run: async () => {
          for (const ch of channels) {
            try { await ch.stop(); } catch { /* expected: one channel's stop() failing must not skip stopping the rest of the channels */ }
          }
          for (const adapter of adapters) {
            try { await adapter.close?.(); } catch { /* expected: one adapter's close() failing must not skip closing the rest of the adapters */ }
          }
        },
      },
      {
        name: 'telemetry_flush',
        budgetMs: Math.round(deadlineMs * 0.08),
        run: async () => {
          // Drain the HTTP surface BEFORE the final usage stop.
          try { await mcpUsageShutdown.flush(); } catch { /* expected: flush() resolves on every path; this guards a future change to that */ }
          try { telemetry.track('shutdown', { uptime: process.uptime() }); } catch { /* expected: shutdown telemetry ping failing must not block telemetry.stop() below it */ }
          try { telemetry.stop(); } catch { /* expected: telemetry flush failing must not block the mcp-client disconnect below it */ }
          try { require('./skills/mcp-client').disconnectAll(); } catch { /* expected: last call in the telemetry_flush stage — must not abort the shutdown sequence */ }
        },
      },
      {
        name: 'pool_drain',
        budgetMs: Math.round(deadlineMs * 0.20),
        run: async () => {
          try {
            const drained = await brain.drainOwnerWrites({ timeoutMs: 1500 });
            if (drained?.timedOut) {
              console.error(`[memda] Timed out waiting for brain write queue; active=${drained.active || 'none'} pending=${drained.pending || 0}`);
            }
          } catch { /* expected: the timedOut branch above already reports queue-drain problems; a throw (vs a timeout) must not skip closing the resources below */ }
          try { await closeSharedActionMemoryWriterClient(); } catch { /* expected: one pool_drain resource close failing must not skip the remaining closes in this stage */ }
          try { await journalRetryConsumer.stop(); } catch { /* expected: journal retry consumer stop failing must not skip the remaining pool_drain closes */ }
          try { await eventLoopWatchdog?.close(); } catch { /* expected: event loop watchdog close failing must not skip the remaining pool_drain closes */ }
          try { require('./lib/credential-snapshot').stopCredentialSnapshot(); } catch { /* expected: credential snapshot stop failing must not skip the remaining pool_drain closes */ }
          try { await require('./lib/rotating-cpu-profiler').closeRotatingCpuProfiler(); } catch { /* expected: CPU profiler close failing must not skip the remaining pool_drain closes */ }
          try { await require('./lib/incident-log').closeIncidentLog(); } catch { /* expected: incident log close failing must not skip the remaining pool_drain closes */ }
          try { stopApiSnapshotPublisher(); } catch { /* expected: API snapshot publisher stop failing must not skip the remaining pool_drain closes */ }
          try { await brainReadPoolClient.close({ timeoutMs: 1500 }); } catch { /* expected: read-pool client close failing must not skip the brain_close stage below */ }
          try { await brainOwnerWorkerClient.close({ timeoutMs: 1500 }); } catch { /* expected: owner-worker client close failing must not skip the brain_close stage below */ }
        },
      },
      {
        name: 'brain_close',
        budgetMs: Math.round(deadlineMs * 0.07),
        run: async () => {
          try { stopLivenessHeartbeat(); } catch { /* expected: liveness heartbeat stop failing must not block closing the HTTP server and DB below it */ }
          // The SAME promise (idempotent), never a second close().
          try { await mcpUsageShutdown.drain(); } catch { /* expected: the drain promise never rejects by construction */ }
          brain.closeDb(true); // force=true bypasses daemon guard
        },
      },
    ];

    try {
      // The truthful verdict, from the REAL stage results.
      mcpUsageShutdown.report(await runShutdownStages(stages, { log: (msg) => console.error(msg) }));
    } catch (e) {
      console.error('[memda] Error during shutdown:', e.message);
    }
    process.exit(0);
  };
  // POSIX registers exactly SIGINT + SIGTERM, as before; win32 has no signal to
  // deliver, so the seam's `platform-shutdown` IPC message reaches the same shutdown().
  onShutdownRequest(shutdown);
  ownerShutdownRequests.install(shutdown); // Replay at most one boot-time request
}
// @a4-epilogue-begin
srv.$provide({
  get main() { return main; },
}, 'f');
}; // @a4-epilogue-end
