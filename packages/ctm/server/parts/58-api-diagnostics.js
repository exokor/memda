const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const handleMemda = require('./04-handle-memda');
const runCtm = require('./06-run-ctm');
const scheduleRecent = require('./17-schedule-recent');
const recordLifecycle = require('./26-record-lifecycle');
const stateSync = require('./27-state-sync');
const imageDelivery = require('./36-image-delivery');
const refreshSession = require('./47-refresh-session');
const apiInstance = require('./48-api-instance');
const bootStaticAssets = require('../../lib/boot-static-assets');
// This process's incarnation and
// the host boot instant, additive on the machine-link `hello`.
const { INCARNATION, hostBootAt } = require('../../lib/process-incarnation');
const path = require('path');



function getCurrentVersion() {
  return S._bootJobs.getCurrentVersion();
}

function _appVersionBackendRestartRequired(info = null) {
  const current = info || (S._appVersionInfoCache && S._appVersionInfoCache.info);
  return !!(S._bootAppVersionInfo && current && current.buildId && S._bootAppVersionInfo.buildId
    && current.buildId !== S._bootAppVersionInfo.buildId);
}

function _runtimeAppVersionInfo(info = null) {
  const current = info || getAppVersionInfo();
  const boot = S._bootAppVersionInfo || current;
  return {
    ...boot,
    terminalProtocol: S.TERMINAL_PROTOCOL_EPOCH,
    assetEpoch: S._staticAssetIdentity,
    backendRestartRequired: _appVersionBackendRestartRequired(current),
    bootBuildId: boot.buildId || '',
    bootAssets: boot.assets || {},
    installedBuildId: current.buildId || '',
    installedAssets: current.assets || {},
  };
}

function appVersionBroadcastIdentity(info) {
  const version = info && typeof info === 'object' ? info : {};
  const components = version.components && typeof version.components === 'object' ? version.components : {};
  const assets = version.assets && typeof version.assets === 'object' ? version.assets : {};
  return [
    version.product || '',
    version.version || '',
    version.buildId || '',
    components.ctm || '',
    components.memda || '',
    assets.desktop || '',
    assets.mobile || '',
  ].join(':');
}

function serverHelloPayload(ws, appVersion, reason = 'connect') {
  const uptime = Math.floor((Date.now() - S._ctmStartTime) / 1000);
  const manifest = refreshSession._buildInstanceManifest({}, uptime);
  const versionInfo = _runtimeAppVersionInfo(appVersion || getAppVersionInfo());
  return {
    type: 'hello',
    clientId: ws && ws.clientId,
    socketGeneration: Number(ws && ws.socketGeneration || 0),
    // Additive — the dialer reads these to tell a box REBOOT from an
    // unannounced CTM restart; an older hub ignores them.
    incarnation: INCARNATION,
    hostBootAt: hostBootAt(),
    // This box applies each
    // relayed input's `relayInput.seq` at most once (lib/relay-input-dedupe.js). The hub replays its
    // unconfirmed inputs ONLY to a box that advertises this — toward an older box they are refused
    // `relay_box_no_dedupe` instead, since replaying without dedupe would duplicate keys.
    relayInputDedupe: 1,
    // This box is its
    // OWN arbiter for a HELD relayed keystroke — it decides at admission whether a replayed key still
    // wins against input typed directly at the box since (lib/relay-held-order.js). Capability only: the
    // hub sets `relayInput.held/ageMs/rttMs` toward such a box, and reports NOTHING about direct-input
    // time on hello (a hello snapshot would race input typed between hello and replay). An older box
    // ignores the fields and keys replay as today.
    relayHeldOrder: 1,
    appVersion: versionInfo,
    instance: apiInstance._compactInstanceEnvelope(manifest),
    stateSync: true,
    // The pressure summary CANNOT ride only on
    // the activation ack — under real load the activation may never get one (measuring->cancelled
    // churn), so the client can hold its deadline and tear its own attachment down. `hello` is the
    // one message every connection gets first,
    // including the reconnect that follows a 4012 self-teardown.
    pressure: wsOutbound._activationPressureSummary(),
    typingE2eTelemetry: S._typingInteractionTelemetryEnabled,
    codexInputTrace: S._typingInteractionTelemetryEnabled,
    streamStatusPatchV2: S.CTM_STREAM_STATUS_PATCH_V2_ENABLED,
    stateSyncClientLedgerV2: true,
    stateSyncInteractiveSupersede: true,
    browserQosV2: S.CTM_BROWSER_QOS_V2_ENABLED,
    stateSyncAtomicHandoffLease: true,
    visibleRevisionWatchdog: S._visibleRevisionWatchdogEnabled,
    terminalGeometryClaimV2: S.CTM_TERMINAL_GEOMETRY_CLAIM_V2_ENABLED,
    terminalTailTruthV2: S.CTM_TERMINAL_TAIL_TRUTH_V2_ENABLED,
    switchPaintBudget: S.SWITCH_PAINT_BUDGET_ENABLED,
    settleFitNoop: S.CTM_SETTLE_FIT_NOOP_ENABLED,
    repaintCauseTaxonomy: S.CTM_REPAINT_CAUSE_TAXONOMY_ENABLED,
    switchIdentitySnapshot: S.CTM_SWITCH_IDENTITY_SNAPSHOT_ENABLED,
    evictedBufferRehydrate: S.CTM_EVICTED_BUFFER_REHYDRATE_ENABLED,
    rehydrateDeltaMaxRows: S.CTM_REHYDRATE_DELTA_MAX_ROWS,
    submitAckTruth: S.CTM_SUBMIT_ACK_TRUTH,
    promptOutbox: S.CTM_PROMPT_OUTBOX,
    outboxTruth: S.CTM_OUTBOX_TRUTH,
    gridProvenance: S.CTM_GRID_PROVENANCE,
    paintClock: S.CTM_PAINT_CLOCK_ENABLED,
    verifiedRescue: S.CTM_VERIFIED_RESCUE_ENABLED,
    paintStaleRelease: S.CTM_PAINT_STALE_RELEASE_ENABLED,
    wsSendAdmission: S.CTM_WS_SEND_ADMISSION_ENABLED,
    wakeManifest: S.CTM_WAKE_MANIFEST_ENABLED,
    wakeStaging: S.CTM_WAKE_STAGING_ENABLED,
    clientWsLiveness: S.CTM_CLIENT_WS_LIVENESS_ENABLED,
    memdaHistoryHttpFallback: S.CTM_MEMDA_HISTORY_HTTP_FALLBACK_ENABLED,
    memdaHistoryLifecycleShadow: S.CTM_MEMDA_HISTORY_LIFECYCLE_SHADOW_ENABLED,
    memdaHistoryLifecyclePresentation: S.CTM_MEMDA_HISTORY_LIFECYCLE_PRESENTATION_ENABLED,
    memdaHistoryContractVersion: 3,
    terminalProtocol: S.TERMINAL_PROTOCOL_EPOCH,
    // Computed fresh per hello (not cached at boot) so a
    // reconnect picks up a flag flip. Tells the client whether to demote its own
    // composerReadyForImage/delivery loop to a render+hint role (server reconciler owns
    // delivery) or keep driving delivery itself (flag off == full legacy path).
    imageServerDelivery: imageDelivery._imageServerDeliveryEnabled(),
    terminalTokenEditWindow: imageDelivery._terminalTokenEditWindowEnabled(),
    // The browser's quiescent surface-digest
    // check. Default ON; the client reads it as `!== false` so an old client is unaffected.
    stateSyncSurfaceConverge: require('../../lib/env-flags').strFlag('CTM_STATE_SYNC_SURFACE_CONVERGE', '') !== '0',
    imageOptimisticAck: imageDelivery._imageOptimisticAckEnabled(),
    imageSubmitGuard: imageDelivery._imageSubmitGuardEnabled(),
    // client-side upload-plane perf toggles (batch concurrency, worker normalize).
    imageParallelUploads: imageDelivery._imageParallelUploadsEnabled(),
    imageWorkerNormalize: imageDelivery._imageWorkerNormalizeEnabled(),
    // Only non-empty when CTM_MIN_CLIENT_BUILD_ENFORCE=1. Reuses the boot build id
    // already computed above (versionInfo.bootBuildId) rather than hashing anything twice.
    minClientBuild: imageDelivery._minClientBuildForHello(ws, versionInfo),
    reason,
  };
}

function sendServerHello(ws, reason = 'connect', appVersion = null) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    wsOutbound._wsSend(ws, JSON.stringify(serverHelloPayload(ws, appVersion, reason)));
    if (S._pendingClientUpdateAdvisory) {
      wsOutbound._wsSend(ws, JSON.stringify(S._pendingClientUpdateAdvisory));
    }
    return true;
  } catch {
    return false;
  }
}

function broadcastAppVersionHello(reason = 'app-version-changed', appVersion = null) {
  const info = appVersion || getAppVersionInfo();
  let sent = 0;
  for (const client of S.wss.clients) {
    if (sendServerHello(client, reason, info)) sent += 1;
  }
  return sent;
}

// The off-thread `staticAssetEpoch` op hashes the RELEASE public/ dir on disk, while
// `_refreshClientUpdateAdvisory` compares against the epoch this boot SERVED (S._staticAssetIdentity,
// server/init/01.js), which covers the user overlay too. Mapping the raw disk hash through the same
// function the boot uses turns it back into "the epoch a fresh boot would serve". With no overlay
// `resolveStaticAssetIdentity` returns its input verbatim, so this is the identity function and the
// value is byte-identical to before the overlay existed.
function _servedEpochForDiskHash(diskIdentity) {
  return bootStaticAssets.resolveStaticAssetIdentity(String(diskIdentity || ''), S._overlayStaticAssets);
}

function _refreshClientUpdateAdvisory(diskEpochValue) {
  const diskEpoch = String(diskEpochValue || '');
  const advisory = S.buildClientUpdateAdvisory(S._staticAssetIdentity, diskEpoch);
  S._pendingClientUpdateAdvisory = advisory;
  if (!advisory) {
    S._lastClientUpdateAdvisoryIdentity = '';
    return { changed: false, cleared: true };
  }
  const identity = `${advisory.currentEpoch}:${advisory.diskEpoch}`;
  if (identity === S._lastClientUpdateAdvisoryIdentity) {
    return { changed: false, advisory };
  }
  S._lastClientUpdateAdvisoryIdentity = identity;
  let clients = 0;
  const payload = JSON.stringify(advisory);
  for (const client of S.wss.clients) {
    if (!client || client.readyState !== 1) continue;
    try {
      wsOutbound._wsSend(client, payload);
      clients += 1;
    } catch {}
  }
  console.warn(
    `[app-version] client-update-available current=${advisory.currentEpoch.slice(0, 12)} `
    + `disk=${advisory.diskEpoch.slice(0, 12)} clients=${clients} `
    + `backendRestartRequired=${advisory.backendRestartRequired ? 1 : 0}`,
  );
  return { changed: true, clients, advisory };
}

// Identity-compare + broadcast tail shared by the sync (startup / offload-disabled) and
// off-thread (watch tick) paths.
function _broadcastAppVersionIfChanged(info, reason) {
  const identity = appVersionBroadcastIdentity(info);
  if (!identity) return { skipped: 'no_identity' };
  if (!S._lastAppVersionBroadcastIdentity) {
    S._lastAppVersionBroadcastIdentity = identity;
    return { initialized: true, version: info.version, buildId: info.buildId };
  }
  if (identity === S._lastAppVersionBroadcastIdentity) {
    return { changed: false, version: info.version, buildId: info.buildId };
  }
  S._lastAppVersionBroadcastIdentity = identity;
  return {
    changed: true,
    clients: broadcastAppVersionHello(reason, info),
    version: info.version,
    buildId: info.buildId,
    assets: info.assets,
  };
}

function checkAndBroadcastAppVersion(reason = 'watch') {
  return _broadcastAppVersionIfChanged(getAppVersionInfo(), reason);
}
function _assembleAppVersionInfo(hashes) {
  return {
    version: getCurrentVersion(),
    product: 'create-memda',
    buildId: hashes.build,
    components: {
      ctm: S.readPackageVersion(path.join(S.__dirname, 'package.json')),
      memda: S.readPackageVersion(path.join(S.MEMDA_REPO_DIR, 'package.json')),
    },
    assets: {
      desktop: hashes.desktop,
      mobile: hashes.mobile,
    },
  };
}
async function _refreshAppVersionInfoOffThread() {
  const prevStatSig = (S._appVersionInfoCache && S._appVersionInfoCache.signature) || '';
  return scheduleRecent._offthreadRead({
    breaker: S._appVersionBreaker,
    op: 'appVersionSignature',
    payload: {
      root: path.join(S.__dirname, '../..'),
      buildFiles: S.APP_BUILD_ID_WATCH_FILES,
      desktopFiles: S.DESKTOP_SHELL_WATCH_FILES,
      mobileFiles: S.MOBILE_SHELL_WATCH_FILES,
      prevStatSig,
    },
    timeoutMs: Math.max(2000, Number(process.env.CTM_APP_VERSION_TIMEOUT_MS) || 10000),
    onSuccess: (res) => {
      if (!res || !res.statSig) return null;
      if (res.statSig === prevStatSig && S._appVersionInfoCache) return S._appVersionInfoCache.info;
      // The signature moved but the worker skipped hashes (shouldn't happen; defensive) → stale.
      if (!res.hashes) return S._appVersionInfoCache ? S._appVersionInfoCache.info : null;
      const info = _assembleAppVersionInfo(res.hashes);
      S._appVersionInfoCache = { signature: res.statSig, info };
      return info;
    },
    // Skip tick: previous info stands; the next tick retries. NEVER stat/hash on main.
    onFail: () => (S._appVersionInfoCache ? S._appVersionInfoCache.info : null),
  });
}
async function checkAndBroadcastAppVersionOffThread(reason = 'watch') {
  if (!S.CTM_APP_VERSION_OFFLOAD || !runCtm._getReadPoolClient()) return checkAndBroadcastAppVersion(reason);
  const info = await _refreshAppVersionInfoOffThread();
  if (!info) return { skipped: 'offthread_unavailable' };
  return _broadcastAppVersionIfChanged(info, reason);
}

async function refreshStaticAssetEpochOffThread() {
  if (!runCtm._getReadPoolClient()) return { skipped: 'read_pool_unavailable' };
  return scheduleRecent._offthreadRead({
    breaker: S._staticAssetEpochBreaker,
    op: 'staticAssetEpoch',
    payload: { root: path.join(S.__dirname, 'public') },
    timeoutMs: Math.max(2000, Number(process.env.CTM_STATIC_ASSET_EPOCH_TIMEOUT_MS) || 15000),
    onSuccess: (result) => {
      const identity = String(result?.identity || '');
      if (!identity) return { skipped: 'empty_identity' };
      // Map the release-only disk hash into the epoch a fresh boot would serve (see
      // _servedEpochForDiskHash), or an overlay install compares an overlay-bearing boot epoch
      // against a release-only hash and broadcasts a bogus `client-update-available` every tick.
      return _refreshClientUpdateAdvisory(_servedEpochForDiskHash(identity));
    },
    onFail: (error) => ({
      skipped: 'read_pool_failed',
      error: String(error?.message || error || 'unknown'),
    }),
  });
}

function registerStaticAssetEpochWatchJob(ctmScheduler) {
  if (!ctmScheduler || typeof ctmScheduler.register !== 'function') return;
  if (S.STATIC_ASSET_EPOCH_WATCH_MS === 0) return;
  ctmScheduler.register({
    name: 'static-asset-epoch-watch',
    intervalMs: S.STATIC_ASSET_EPOCH_WATCH_MS,
    startDelayMs: S.STATIC_ASSET_EPOCH_WATCH_MS,
    priority: 3,
    pool: 'io',
    run: refreshStaticAssetEpochOffThread,
  });
}

function registerAppVersionWatchJob(ctmScheduler) {
  if (!ctmScheduler || typeof ctmScheduler.register !== 'function') return;
  const rawInterval = Number(process.env.CTM_APP_VERSION_WATCH_MS);
  if (rawInterval === 0) return;
  const intervalMs = Math.max(5000, Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : 15000);
  checkAndBroadcastAppVersion('startup');
  ctmScheduler.register({
    name: 'app-version-watch',
    intervalMs,
    startDelayMs: intervalMs,
    priority: 3,
    pool: 'io',
    // `pool:'io'` is only a concurrency limiter — run() executes on main, so the tick
    // must DISPATCH its stat/hash to the read pool (see checkAndBroadcastAppVersionOffThread).
    run: async () => checkAndBroadcastAppVersionOffThread('watch'),
  });
}

function getAppVersionInfo(opts = {}) {
  // Interactive callers (server-hello ~1/min, instance manifest, /api/app-version) serve
  // the cached info without ANY statSync — the 15s watch tick keeps it fresh off-thread (and
  // broadcasts hello on change, so ≤1 tick of staleness is invisible). forceStat restores the
  // legacy stat-verify read for callers that need it; with the offload disabled the legacy
  // behavior (stat every call) is unchanged.
  if (S.CTM_APP_VERSION_OFFLOAD && !opts.forceStat && S._appVersionInfoCache) {
    return S._appVersionInfoCache.info;
  }
  const root = path.join(S.__dirname, '../..');
  const watchedFiles = Array.from(new Set([
    ...S.APP_BUILD_ID_WATCH_FILES,
    ...S.DESKTOP_SHELL_WATCH_FILES,
    ...S.MOBILE_SHELL_WATCH_FILES,
  ]));
  const signature = S.statSignatureForFiles(root, watchedFiles);
  if (S._appVersionInfoCache && S._appVersionInfoCache.signature === signature) {
    return S._appVersionInfoCache.info;
  }
  const build = S.hashFileContents(root, S.APP_BUILD_ID_WATCH_FILES);
  const desktopShell = S.hashFileContents(root, S.DESKTOP_SHELL_WATCH_FILES);
  const mobileShell = S.hashFileContents(root, S.MOBILE_SHELL_WATCH_FILES);
  const info = _assembleAppVersionInfo({
    build: build.hash,
    desktop: desktopShell.hash,
    mobile: mobileShell.hash,
  });
  S._appVersionInfoCache = { signature, info };
  return info;
}

function apiAppVersion(req, res) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(_runtimeAppVersionInfo(getAppVersionInfo())));
}
// services/ops route cluster, moved to lib/api/services.js (registered
// via registerApiRoutes('services', ...) + dispatched by lib/api-router.js
// at the top of handleApi). Every route here is a dispatch-only mapping —
// the handler stays a top-level function/const in server.js (see the
// module's header comment) — so configure() only needs those references,
// not any deeper internal state, and can run at the same point as
// worktreesApi.configure() above.
// The handler bodies below were
// extracted verbatim from handleApi's legacy if/else chain into named top-level
// functions (behavior unchanged -- only the dispatch mechanism moved to
// lib/api-router.js via lib/api/setup.js, lib/api/diagnostics.js,
// lib/api/misc-ops.js's configure()/register()). See lib/api/services.js's
// header for the DISPATCH-ONLY convention this follows.

async function apiDiagnosticsClientFreeze(req, res, url) {
    try {
      const body = await handleMemda.readJsonRequestBody(req, { limitBytes: 64 * 1024 });
      const samples = Array.isArray(body?.samples) ? body.samples.slice(-40) : [];
      const tasks = Array.isArray(body?.longTasks) ? body.longTasks.slice(-20) : [];
      const errors = Array.isArray(body?.errors) ? body.errors.slice(-6) : [];
      if (!samples.length && !tasks.length && !errors.length) {
        return handleMemda.sendJsonResponse(res, 200, { ok: true, ignored: true });
      }
      const gapSec = Math.max(0, Math.round(Number(body?.gapMs) / 1000) || 0);
      const legacyReason = String(body?.reason || 'gap').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 20) || 'unknown';
      console.warn(
        `[client-freeze:legacy-raw] classification=unknown reason=${legacyReason} `
        + `gapSec=${gapSec} samples=${samples.length} longTasks=${tasks.length} errors=${errors.length}`,
      );
      return handleMemda.sendJsonResponse(res, 200, {
        ok: true,
        legacy: true,
        classification: 'unknown',
        samples: samples.length,
        errors: errors.length,
      });
    } catch (e) {
      return handleMemda.sendJsonResponse(res, 400, { error: e.message });
    }
  }

async function apiDiagnosticsClientHealthPing(req, res, url) {
    return handleMemda.sendJsonResponse(res, 200, { ok: true, schemaVersion: 1, serverNow: Date.now(), serverBootId: S._serverBootId });
  }

async function apiDiagnosticsLifecycle(req, res, url) {
    const now = Date.now();
    const rows = [...S.sessions.values()].map(session => recordLifecycle._lifecycleSessionDiagnostics(session, now));
    return handleMemda.sendJsonResponse(res, 200, {
      ok: true,
      generatedAt: now,
      config: S._lifecycleConfig,
      // ONE pressure authority, exposed VERBATIM (identical object
      // perf-summary.pressure reads). COMPAT: the earlier top-level observed/effective/
      // budgetInput* kept as a SIBLING `footprint` key (never nested in `pressure`, so
      // the deep-equal test still holds) for any reader outside this repo's grep coverage.
      pressure: S._loadPressure.getStatus(),
      footprint: { observed: S._sessionResourceSampler.snapshot?.pressure, effective: S._lifecyclePressure.level, budgetInputKind: S._lastLifecycleBudget.inputKind, budgetInputMB: S._lastLifecycleBudget.inputMB },
      // How long the CURRENT warn episode has persisted --
      // 0/null when pressure is not warn right now. This is the input automaticParkSweepPolicy's
      // warnPark gate reads, surfaced so a reader can see why (or why not) warn is parking.
      warnEpisode: {
        startedAt: S._lifecycleWarnEpisodeStartedAt || null,
        persistedMs: S._lifecycleWarnEpisodeStartedAt ? Math.max(0, now - S._lifecycleWarnEpisodeStartedAt) : 0,
      },
      wakeExperimentArm: S._lifecycleWakeExperimentArm || null,
      observationHours: S._lifecycleConfig.idleParkShadow ? (now - S._lifecycleStartedAt) / 3_600_000 : 0,
      shadowObservationStartedAt: S._lifecycleConfig.idleParkShadow ? S._lifecycleStartedAt : null,
      activationGate: S._lifecycleActivationGate.snapshot(),
      counts: {
        live: rows.filter(row => row.state === 'live').length,
        parked: rows.filter(row => row.state === 'parked').length,
        deferred: rows.filter(row => row.state === 'deferred').length,
        waking: rows.filter(row => row.state === 'waking').length,
        total: rows.length,
      },
      ...S._lifecycleDiagnostics.snapshot({ sessions: rows }),
    });
  }

async function apiDiagnosticsSessionResources(req, res, url) {
    await stateSync._sampleLifecycleResources();
    const lifecycleOrphans = await recordLifecycle._refreshLifecycleOrphanTotals();
    const now = Date.now();
    const rows = [...S.sessions.values()].map(session => recordLifecycle._lifecycleSessionDiagnostics(session, now))
      .sort((a, b) => b.rssMB - a.rssMB || a.id.localeCompare(b.id));
    // (a) physical footprint: async footprint sample per
    // live session, spawned off the main thread via child_process — never a synchronous
    // call. `sampleFootprints` resolves per-pid to `null` on any failure (footprint
    // missing, non-macOS, permission denied, pid already gone), so every row keeps
    // the field present rather than dropping it.
    try {
      const idToPid = new Map(stateSync._lifecycleResourceRoots().map(root => [root.id, root.pid]));
      const footprintByPid = await S._sessionResourceSampler.sampleFootprints([...idToPid.values()]);
      for (const row of rows) {
        const pid = idToPid.get(row.id);
        row.physFootprintMB = pid && footprintByPid.has(pid) ? footprintByPid.get(pid) : null;
      }
    } catch (error) {
      console.warn(`[diagnostics] session physical-footprint sampling failed: ${error.message}`);
    }
    // The pool's own
    // latest host-threadpool reading, exposed under `pool.threadpool`.
    // Null before the pool's first frame (nothing forked yet, or its
    // first probe/report tick hasn't landed).
    const poolThreadpoolSnapshot = S.sessionHostManager.getPoolThreadpoolSnapshot?.() || null;
    return handleMemda.sendJsonResponse(res, 200, {
      ok: true,
      sampledAt: S._sessionResourceSampler.snapshot.sampledAt,
      pressure: S._sessionResourceSampler.snapshot.pressure,
      pressureEffective: S._lifecyclePressure.level,
      signals: S._sessionResourceSampler.snapshot.signals || {},
      host: S._sessionResourceSampler.snapshot.host,
      unattributedLifecycleOrphans: lifecycleOrphans,
      sessions: rows,
      pool: {
        threadpool: poolThreadpoolSnapshot
          ? { ...poolThreadpoolSnapshot, ageMs: Date.now() - poolThreadpoolSnapshot.receivedAt }
          : null,
      },
    });
  }
exports.getCurrentVersion = getCurrentVersion;
exports._appVersionBackendRestartRequired = _appVersionBackendRestartRequired;
exports._runtimeAppVersionInfo = _runtimeAppVersionInfo;
exports.appVersionBroadcastIdentity = appVersionBroadcastIdentity;
exports.serverHelloPayload = serverHelloPayload;
exports.sendServerHello = sendServerHello;
exports.broadcastAppVersionHello = broadcastAppVersionHello;
exports._refreshClientUpdateAdvisory = _refreshClientUpdateAdvisory;
exports._servedEpochForDiskHash = _servedEpochForDiskHash;
exports._broadcastAppVersionIfChanged = _broadcastAppVersionIfChanged;
exports.checkAndBroadcastAppVersion = checkAndBroadcastAppVersion;
exports._assembleAppVersionInfo = _assembleAppVersionInfo;
exports._refreshAppVersionInfoOffThread = _refreshAppVersionInfoOffThread;
exports.checkAndBroadcastAppVersionOffThread = checkAndBroadcastAppVersionOffThread;
exports.refreshStaticAssetEpochOffThread = refreshStaticAssetEpochOffThread;
exports.registerStaticAssetEpochWatchJob = registerStaticAssetEpochWatchJob;
exports.registerAppVersionWatchJob = registerAppVersionWatchJob;
exports.getAppVersionInfo = getAppVersionInfo;
exports.apiAppVersion = apiAppVersion;
exports.apiDiagnosticsClientFreeze = apiDiagnosticsClientFreeze;
exports.apiDiagnosticsClientHealthPing = apiDiagnosticsClientHealthPing;
exports.apiDiagnosticsLifecycle = apiDiagnosticsLifecycle;
exports.apiDiagnosticsSessionResources = apiDiagnosticsSessionResources;
