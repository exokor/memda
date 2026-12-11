const S = require('../state');
const getMemda = require('./02-get-memda');
const resolveMemda = require('./31-resolve-memda');
const refreshSession = require('./47-refresh-session');
const apiInstance = require('./48-api-instance');
const http = require('http');
const backupOverdue = require('../../lib/backup-overdue');
// The daily-backup ledger is a process
// singleton shared with the scheduler (db/parts/16-create-backup.js) and the runner (server/init/05.js)
// — read it through the same accessor so the health provider names the cause of the last daily attempt.
const { getDailyBackupLedger } = require('../../lib/daily-backup-ledger');
// The pair
// protocol, read FRESH at request time — "what would a Memda spawned right now require?" — against
// the value THIS CTM booted with (S._bootPairProtocol, captured in server/init/01.js).
const { readOnDiskPairProtocol } = require('@memda/shared/ctm-memda-pair-protocol');
// The read-only restart gate is served
// ADDITIVELY on this route, the desktop's one standing poll (GLOBAL_BANNER_POLL_MS = 20000), so the
// banner can tell whether a restart would be accepted BEFORE it offers one. The gate instance and its
// seams live with the restart door (server/parts/52-restart-guard.js) — this is one call.
const { readRestartGate } = require('./52-restart-guard');

// The daily-backup overdue verdict ("a day with no successful core backup must
// raise a visible alert"). The verdict is pure (lib/backup-overdue.js); the listing + the env flag
// live here. Cached 60 s single-flight so the status poll pays at most one backup-dir listing per
// minute — the golden-signals block below deliberately adds no per-poll I/O, and this keeps that
// contract. Read-only.
let _coreBackupHealthProvider = null;
function _getCoreBackupHealth() {
  if (!_coreBackupHealthProvider) {
    _coreBackupHealthProvider = backupOverdue.createCoreBackupHealthProvider({
      listBackupsAsync: () => S.dbModule.listBackupsAsync(),
      thresholdMs: Number(process.env.CTM_BACKUP_OVERDUE_MS) || undefined,
      ttlMs: 60000,
      // Read today's ledger inside the SAME 60 s cache (no extra per-poll I/O). A read failure
      // degrades to null — the banner keeps today's sentence — and never throws into the poll.
      // `read(day)` needs TODAY's UTC day (the scheduler's own key): without it normalizeState resets
      // the attempt list to empty and the banner could never name the cause.
      readLedger: () => getDailyBackupLedger({ getDbPath: () => S.currentDbPath }).read(new Date().toISOString().slice(0, 10)),
    });
  }
  return _coreBackupHealthProvider.get().catch(() => null);
}



// The banner resolves the title of each
// session a needless restart interrupted, at SERVE time — the restart row holds ids only, never user
// text. Reads through the SAME server-state accessor (`S.getSession`) every other session read uses,
// never the raw session map (session-access lint). Returns `{ title }`, or null for a session no
// longer open (the banner then reads "Session no longer open" and draws no link). Pure, defensive: a
// missing id or an empty title falls back to the id rather than throwing off the status poll.
function _bannerSessionInfo(id) {
  const session = S.getSession(String(id));
  if (!session) return null;
  const viewText = session.titleView && typeof session.titleView.text === 'string'
    ? session.titleView.text.trim()
    : '';
  const title = viewText
    || (typeof session.title === 'string' && session.title.trim())
    || (typeof session.label === 'string' && session.label.trim())
    || String(id);
  return { title };
}

function _memdaVisibilityStatus() {
  const bySession = {};
  for (const session of S.sessions.values()) {
    const agentType = S.normalizeAgentType(
      session?.type || session?.agentType || session?.meta?.type || session?.meta?.agentType || '',
    );
    if (!session || agentType !== 'memda') continue;
    const source = resolveMemda._resolveMemdaHistorySource(session);
    const lag = resolveMemda._memdaSessionRowsFreshness(source);
    bySession[session.id] = {
      projection_lag_bytes: Math.max(0, Number(lag.lagBytes || 0)),
      projection_lag_seconds: Math.max(0, Number(lag.lagSeconds || 0)),
      projection_state: lag.state || '',
      running: !!session.abortController,
      ws_admission: S._memdaAdmissionBySession.get(session.id) || {
        interactive: { sent: 0, droppedBackpressure: 0, closedBackpressure: 0 },
        stream: { sent: 0, droppedBackpressure: 0, closedBackpressure: 0 },
        bulk: { sent: 0, droppedBackpressure: 0, closedBackpressure: 0 },
      },
    };
  }
  return {
    sessions: bySession,
    ws_admission_by_class: S._wsAdmissionByClass,
  };
}

// Observation only — CTM does NOT supervise the MCP gateway (Memda does, via
// lib/mcp-gateway-client.js). This is a read-only reachability probe against
// the gateway's own /_healthz, same idea as getMemdaStatusDataOrNull() but
// far cheaper (no JSON body, no auth) and bounded to 300ms so a dead/absent
// gateway never slows down the services-status poll.
function _mcpGatewayPort() {
  const port = Number(process.env.MEMDA_MCP_GATEWAY_PORT);
  return Number.isFinite(port) && port > 0 ? port : 3458;
}

function fetchMcpGatewayStatus(timeoutMs = 300) {
  const port = _mcpGatewayPort();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (running) => {
      if (settled) return;
      settled = true;
      resolve({ running, port, source: 'healthz' });
    };
    // CTM_PRIMARY_PORT_FROM_TEST: http.get() can throw
    // SYNCHRONOUSLY (the shared network guard does this for a test-context call to
    // a primary port; other guards/interceptors could too) -- before this try/catch,
    // that throw propagated out of the Promise executor uncaught, breaking this
    // function's own documented contract ("never throw or reject", "a dead/absent
    // gateway never slows down the services-status poll") and surfacing as an
    // "uncaught request error" on every /api/services/status request, which is
    // exactly what every server-fixture-based integration test hits on boot. The
    // existing req.on('error', ...) below only covers ASYNC failures (ECONNREFUSED
    // etc.) after http.get() returns a request object -- it was never reachable for
    // a throw that happens before `req` is assigned.
    let req;
    try {
      req = http.get(
        { host: '127.0.0.1', port, path: '/_healthz', timeout: timeoutMs },
        (res) => {
          // Drain so the socket can be reused/closed cleanly; body content
          // ('ok') isn't needed beyond the 200 status.
          res.resume();
          finish(res.statusCode === 200);
        },
      );
    } catch {
      finish(false);
      return;
    }
    req.on('timeout', () => { req.destroy(); finish(false); });
    req.on('error', () => finish(false));
  });
}

// Ledger visibility:
// extends the reachability probe above to the gateway's /_status
// route so the memory ledger can carry per-server RSS/state/call-count
// gauges, not just a boolean reachability flag. Same "loud-but-safe" posture
// as fetchMcpGatewayStatus(): a dead/absent/slow gateway, a malformed body,
// or an auth failure all resolve to the zeroed shape below rather than
// throwing or rejecting — this must never make perf-summary 500 or stall.
function _mcpGatewayZeroedStatus() {
  return { reachable: false, servers: {}, totalRssBytes: 0, warmChildren: 0 };
}

function fetchMcpGatewayLedgerStatus(timeoutMs = 300) {
  const port = _mcpGatewayPort();
  const token = process.env.MEMDA_MCP_GATEWAY_TOKEN || '';
  return new Promise((resolve) => {
    let settled = false;
    const finish = (status) => {
      if (settled) return;
      settled = true;
      resolve(status);
    };
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    // Same fix as fetchMcpGatewayStatus() above: http.get() can throw
    // synchronously (test-context guard on a primary port, or otherwise), which
    // must resolve to the documented zeroed/unreachable shape, never reject.
    let req;
    try {
      req = http.get(
        { host: '127.0.0.1', port, path: '/_status', timeout: timeoutMs, headers },
        (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          finish(_mcpGatewayZeroedStatus());
          return;
        }
        const chunks = [];
        let tooBig = false;
        res.on('data', (chunk) => {
          if (tooBig) return;
          chunks.push(chunk);
          // Bounded read: /_status is a small in-memory summary, never a
          // multi-MB payload; a runaway response is treated as unreachable
          // rather than buffered without limit.
          if (chunks.reduce((sum, c) => sum + c.length, 0) > 256 * 1024) {
            tooBig = true;
            req.destroy();
            finish(_mcpGatewayZeroedStatus());
          }
        });
        res.on('end', () => {
          if (tooBig) return;
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const rawServers = (body && typeof body.servers === 'object' && body.servers) || {};
            const servers = {};
            let totalRssBytes = 0;
            let warmChildren = 0;
            for (const [name, entry] of Object.entries(rawServers)) {
              const downstream = (entry && typeof entry.downstream === 'object' && entry.downstream) || {};
              const rssBytes = Number.isFinite(downstream.rssBytes) ? downstream.rssBytes : 0;
              const state = downstream.state || 'unknown';
              servers[name] = {
                state,
                pid: Number.isFinite(downstream.pid) ? downstream.pid : null,
                rssBytes,
                toolCalls: Number(entry && entry.toolCalls) || 0,
                sessions: Number(entry && entry.sessions) || 0,
                adopted: Number(entry && entry.adopted) || 0,
              };
              totalRssBytes += rssBytes;
              if (state === 'warm') warmChildren += 1;
            }
            finish({ reachable: true, servers, totalRssBytes, warmChildren });
          } catch {
            finish(_mcpGatewayZeroedStatus());
          }
        });
      },
    );
    } catch {
      finish(_mcpGatewayZeroedStatus());
      return;
    }
    req.on('timeout', () => { req.destroy(); finish(_mcpGatewayZeroedStatus()); });
    req.on('error', () => finish(_mcpGatewayZeroedStatus()));
  });
}

async function apiServicesStatus(req, res) {
  const {
    ctmUptime,
    sync,
    workspaceBindings,
    localEdge,
    security,
    terminalUx,
    deadMan,
    hostedReadiness,
  } = await apiInstance._buildHostedRuntimeContext();
  const memdaStatus = await refreshSession._getMemdaStatusSafe({ snapshot: true }); // Per request, never the 20 s hosted context
  const instance = refreshSession._buildInstanceManifest(memdaStatus, ctmUptime); // The manifest block uses the same snapshot
  const mcpGateway = await fetchMcpGatewayStatus();
  const memdaRuntimeStatus = memdaStatus.running
    ? await getMemda.getMemdaStatusDataOrNull(500)
    : null;
  const memdaRuntimeData = memdaRuntimeStatus?.data || memdaRuntimeStatus || null;
  const memdaVisibilityStatus = _memdaVisibilityStatus();
  // The daily-backup overdue verdict, read through its own 60 s cache (see
  // _getCoreBackupHealth above), so this poll never pays a per-request backup-dir listing.
  // null only if the listing threw on the very first call.
  const backupHealth = await _getCoreBackupHealth();
  // Golden-four signals + the derived global degradation banner. Every
  // input here is already an in-memory read (perf-tracker's own event-loop
  // histogram; memdaStatus.mcpMonitor, itself opportunistically cached off
  // the supervisor's existing /healthz poll — see memda-supervisor.js; and
  // memdaRepair's current in-memory incident) — this adds no new I/O to the
  // services-status poll.
  let goldenSignals = { golden_signals: null, global_banner: null };
  try {
    const mcpMonitor = memdaStatus.mcpMonitor || {};
    // The
    // golden-signals SLO owner reads the SAME in-memory typing trace store the worker-stage/
    // client-reported note() calls already feed — no new I/O, same contract as every other
    // golden-signal input above.
    const typingWindow = S._typingInteractionTraces.getWindowSummary(S.golden.TYPING_SLO_WINDOW_MS);
    // The pool's own latest
    // host-threadpool reading, aged relative to now -- null/'unknown' before the pool's
    // first frame (boot grace; see golden-signals.js's _computePoolThreadpoolAlarm).
    const poolThreadpoolSnapshot = S.sessionHostManager.getPoolThreadpoolSnapshot?.() || null;
    const poolThreadpool = poolThreadpoolSnapshot
      ? { ...poolThreadpoolSnapshot, ageMs: Date.now() - poolThreadpoolSnapshot.receivedAt }
      : null;
    // The self-restart watchdog's own
    // snapshot feeds the two self-restart alarms. A boot that never ran the watchdog (WATCH=0, or
    // a dev/test role without CTM_SELF_RESTART_DEV=1) leaves S._selfRestartWatchdog unset, so the
    // reference is guarded the way this tree guards conditionally-present S state; the alarms then
    // stay false through computeGoldenSignals' null default rather than throwing off the poll.
    const selfRestart = (typeof S._selfRestartWatchdog !== 'undefined' && S._selfRestartWatchdog)
      ? S._selfRestartWatchdog.snapshot()
      : null;
    goldenSignals = S.golden.computeGoldenSignals({
      eventLoopP99Ms: S._perfTracker.getEventLoopStats?.()?.delay?.p99Ms ?? null,
      memdaEventLoopP99Ms: mcpMonitor.memda_event_loop_p99_ms ?? null,
      walBytes: mcpMonitor.wal?.bytes ?? null,
      jobsStaleCount: mcpMonitor.jobs_stale?.count ?? 0,
      jobsStaleWorst: mcpMonitor.jobs_stale?.worst ?? null,
      // Memda's per-job stale entries (worst first) name each stale job with its age.
      // An older memda omits `entries`; the null fallback keeps the count+worst sentence (mixed-version safe).
      jobsStaleEntries: mcpMonitor.jobs_stale?.entries ?? null,
      restartsLastHour: mcpMonitor.restarts_last_hour ?? 0,
      governor: mcpMonitor.governor ?? null,
      governorAgeMs: mcpMonitor.governor_age_ms ?? null,
      memdaIncident: S.memdaRepair.getIncident(),
      typingCount: typingWindow.count,
      typingP95Ms: typingWindow.p95Ms,
      typingUnpainted: typingWindow.unpainted,
      typingGateTop: typingWindow.gateTop,
      poolThreadpool,
      selfRestart,
      // This CTM's display name, so
      // every banner item says WHERE. The hub-bridge's own selfIdentity() is the canonical manifest
      // build the hello/pool use (server/init/13.js:826); it is memoized 30 s and never throws
      // (lib/self-identity-memo.js returns an empty identity on a failed build), and the
      // `<= ''` fallback is only for a dev/test role that never built S.hubBridge.
      machineName: (S.hubBridge && typeof S.hubBridge.selfIdentity === 'function')
        ? (S.hubBridge.selfIdentity().displayName || null)
        : null,
      // Titles for the sessions a needless restart interrupted, resolved at serve time off the
      // server-state accessor (never the raw session map). Only the self_restart_false item reads it.
      sessionInfo: _bannerSessionInfo,
      // The daily-backup overdue bit rides the SAME alarm/banner machinery as every other
      // signal above (so it gets the hysteresis at the bottom of this block for free).
      coreBackupOverdue: !!(backupHealth && backupHealth.core_backup_overdue),
      coreBackupAgeMs: backupHealth ? backupHealth.age_ms : null,
      // The full verdict, so the sentence names the last attempt's cause and CTM's next action.
      coreBackupHealth: backupHealth,
    });
    // The banner this drives is an IN-FLOW element above <main>, so every show/hide changes
    // #terminal-area's height and therefore the PTY grid — a SIGWINCH and a re-activation that
    // briefly closes terminal input. Since the alarms are bare threshold comparisons over noisy
    // metrics, a reading sitting at its threshold used to flip the banner every poll and flap the
    // terminal rows with it (live: 41<->39, termAreaH 719 shown / 751 hidden at a constant
    // innerH 859). Debounce the layout-affecting transition here, once, for every client.
    const hysteresis = S.golden.applyBannerHysteresis({
      banner: goldenSignals.global_banner,
      state: S._globalBannerHysteresisState,
    });
    S._globalBannerHysteresisState = hysteresis.state;
    goldenSignals = { ...goldenSignals, global_banner: hysteresis.banner };
  } catch (e) {
    S.errorSink.report('services-status:golden-signals', e);
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    // Own the outcome: the services status cannot report `ok` while
    // keystroke-to-paint is above budget, nor when the golden signals threw (null -> unknown ->
    // ok:false, never ok by silence). `insufficient` (not enough samples, none unpainted) is ok.
    ok: S.golden.servicesStatusOk(goldenSignals.golden_signals),
    // ADDITIVE — the read-only gate, cached 30 s single-flight, so this poll
    // carries it with no new fetch and no new timer. Nothing above changes. An optional
    // `?restart_id=<id>` (its charset bounded) narrows `last_restart` to THAT press's receipt, so a
    // client resolving a pending restart never reads another press's stale verdict.
    restart_gate: await readRestartGate((() => {
      const id = new URL(req.url || '/', 'http://localhost').searchParams.get('restart_id');
      return id && /^[A-Za-z0-9-]{1,128}$/.test(id) ? { restartId: id } : undefined;
    })()),
    ctm: {
      running: true,
      pid: process.pid,
      uptime: ctmUptime,
      started_at: new Date(S._ctmStartTime).toISOString(), boot_sha: S._bootBuildSha || null, memory: require('../../lib/agent-memory-runtime').snapshot(),
    },
    memda: {
      running: memdaStatus.running,
      pid: memdaStatus.pid,
      uptime: Number.isFinite(memdaStatus.uptime) ? memdaStatus.uptime : null,
      started_at: memdaStatus.startedAt || null,
      pid_source: memdaStatus.pidSource || null,
      stale_pid: memdaStatus.stalePid || null,
      repaired_pid_file: !!memdaStatus.repairedPidFile,
      removed_stale_pid_file: !!memdaStatus.removedStalePidFile,
      code: memdaStatus.code || null,
      error: memdaStatus.error || null,
      native_dependency: memdaStatus.nativeDependency || null,
      // "why won't it start" passthrough — see
      // memda-supervisor.js's bootFailureForStatus(). null when the daemon
      // is running/ready or the boot-failure report is stale/absent.
      boot_failure: memdaStatus.bootFailure || null,
      last_start_error: memdaStatus.lastStartError || null,
      mcp_ready: memdaStatus.mcpReady || null,
      mcp_monitor: memdaStatus.mcpMonitor || null,
      governor: memdaStatus.mcpMonitor?.governor || null,
      governor_age_ms: memdaStatus.mcpMonitor?.governor_age_ms ?? null,
      diagnostics: memdaRuntimeData?.diagnostics || null,
      visibility: memdaVisibilityStatus,
      // code-version staleness + schema-ahead, passed through
      // verbatim from memda's own /healthz (see memda-supervisor.js's
      // mcpMonitorSnapshot()) for the header restart banner.
      code: memdaStatus.mcpMonitor?.code || null,
      schema: memdaStatus.mcpMonitor?.schema || null,
      // readiness.brain_query passthrough (see mcpMonitorSnapshot()).
      brain_query: memdaStatus.mcpMonitor?.brain_query || null,
    },
    mcpGateway,
    // The CTM↔Memda pair protocol, top-level beside `memda` so a
    // client/operator reads the skew WITHOUT a restart-watch: ctm = the value this process booted
    // with, memda_on_disk = what a Memda spawned now would require (null = unreadable), skew = the
    // on-disk value is ahead (the state that makes POST /api/restart/memda answer 409
    // ctm_restart_required). The read is one small sync file read per status poll — the file is
    // checked in, and a cached copy would answer for a tree that is no longer on disk.
    pair_protocol: (() => {
      const ctm = S._bootPairProtocol || 0;
      const disk = readOnDiskPairProtocol();
      return { ctm, memda_on_disk: disk.ok ? disk.version : null, skew: ctm > 0 && disk.ok && disk.version > ctm }; // ctm 0 = unknown boot value: fail open, never a skew
    })(),
    instance,
    sync,
    workspaceBindings,
    localEdge,
    security,
    terminalUx,
    deadMan,
    hostedReadiness,
    memda_visibility: memdaVisibilityStatus,
    dbRequestGuard: S._mainDbCensus.getRequestGuard(),
    // Marker presence: the boot
    // step's result -- whether this process is the primary and which live data dirs it marked. Read
    // from memory, never from disk, so the status route does no filesystem work. A missing marker
    // shows false -- visible, never fatal (the guard's default roots still protect ~/.memda/{data,live-data}).
    liveDataMarkers: S._liveDataProtection
      ? { primary: S._liveDataProtection.primary, ...S._liveDataProtection.markers }
      : null,
    image_upload: S._imageUploadCanary.status(),
    prompt_submissions: {
      contract_enabled: S.CTM_SUBMIT_PROMPT_CONTRACT_ENABLED,
      envelope_honesty_enabled: true,
      by_source: S.promptSubmissionCounters.snapshot(),
    },
    // Golden-four health signals + the derived global banner (client:
    // public/index.html's pollServiceStatus() — see that function for how the
    // banner is rendered/dismissed).
    golden_signals: goldenSignals.golden_signals,
    global_banner: goldenSignals.global_banner,
    // The quiet list — alarms with
    // no owner step right now, in the SAME item shape as global_banner.items. The client renders it on
    // this machine's own card on #machines ("Recent health notes"), not as a top banner. Additive and
    // independent of `global_banner`: it is populated even when that is null.
    quiet_items: goldenSignals.quiet_items || [],
    // The daily-backup block — "a day with no successful core backup" made
    // visible. `last_core_backup_at` is the newest COMPLETE set carrying a verified core member
    // (null when there has never been one); `core_backup_overdue` is true once that is older than
    // CTM_BACKUP_OVERDUE_MS (default 26 h), or when there is none at all. Read-only; null only if
    // the first listing failed.
    backup: backupHealth,
    // Live hosts running old code (next boot hands them off) and hosts whose handoff failed.
    sessionHosts: _sessionHostCompatCounts(),
  }));
}

function _sessionHostCompatCounts() {
  const counts = { upgradePending: 0, stale: 0 };
  const compat = S.sessionHostManager && S.sessionHostManager.hostCompatibility;
  if (!compat || typeof compat.values !== 'function') return counts;
  for (const c of compat.values()) {
    if (c && c.reason === 'upgrade-pending') counts.upgradePending += 1;
    if (c && c.staleHost) counts.stale += 1;
  }
  return counts;
}
exports._memdaVisibilityStatus = _memdaVisibilityStatus;
exports._mcpGatewayPort = _mcpGatewayPort;
exports.fetchMcpGatewayStatus = fetchMcpGatewayStatus;
exports._mcpGatewayZeroedStatus = _mcpGatewayZeroedStatus;
exports.fetchMcpGatewayLedgerStatus = fetchMcpGatewayLedgerStatus;
exports.apiServicesStatus = apiServicesStatus;
exports._sessionHostCompatCounts = _sessionHostCompatCounts;
