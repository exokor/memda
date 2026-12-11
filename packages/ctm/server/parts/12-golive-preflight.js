const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const checkpointWal = require('./10-checkpoint-wal');
const markServer = require('./19-mark-server');
const refreshSession = require('./47-refresh-session');
const apiInstance = require('./48-api-instance');
const path = require('path');
const instanceLock = require('../../lib/instance-lock');
const GOLIVE_PEER_FETCH_TIMEOUT_MS = 3000;



/**
 * Probe the Anthropic API with a key to find the best accessible model.
 * Returns a Promise that resolves to { model, error } — model is null if no
 * model works (invalid key) or the key itself is bad (auth error).
 */
function probeModel(apiKey, baseUrl, customHeadersB64, modelOrder) {
  const https = require('https');
  // Normalise base URL: strip trailing /v1 so we can append /v1/messages cleanly
  const endpoint = (baseUrl || 'https://api.anthropic.com').replace(/\/v1\/?$/, '').replace(/\/?$/, '') + '/v1/messages';

  return new Promise((resolve) => {
    const models = [...(modelOrder || S.MODEL_PROBE_ORDER)];
    let authFailed = false;

    function tryNext() {
      if (authFailed || models.length === 0) { resolve({ model: null }); return; }
      const model = models.shift();
      const bodyStr = JSON.stringify({ model, max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] });
      const headers = {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-api-key': apiKey,
      };
      if (customHeadersB64) {
        const raw = Buffer.from(customHeadersB64, 'base64').toString();
        for (const line of raw.split('\n')) {
          const ci = line.indexOf(':');
          if (ci > 0) headers[line.slice(0, ci).trim().toLowerCase()] = line.slice(ci + 1).trim();
        }
      }
      try {
        const u = new URL(endpoint);
        const pr = https.request(
          { hostname: u.hostname, port: u.port || 443, path: u.pathname, method: 'POST', headers, timeout: 4000 },
          (r2) => {
            let data = '';
            r2.on('data', c => data += c);
            r2.on('end', () => {
              try {
                const d = JSON.parse(data);
                if (d.type === 'message') { resolve({ model }); return; }
                const errType = d.error?.type || '';
                if (errType === 'authentication_error') { authFailed = true; resolve({ model: null, authError: true }); return; }
                // rate_limit_error / not_found_error → model not accessible, try next
              } catch {}
              tryNext();
            });
          }
        );
        pr.on('error', () => tryNext());
        pr.on('timeout', () => { pr.destroy(); tryNext(); });
        pr.write(bodyStr);
        pr.end();
      } catch { tryNext(); }
    }
    tryNext();
  });
}

// The `claude auth status` probe itself lives in lib/coding-agent-auth.js;
// this maps its AccountStatus onto the setup-test {ok, model, reply}/{ok:false, error} copy.
function claudeCliAccountError(account) {
  if (account.signedIn === false) return 'CLI installed but not signed in. Run `claude auth login`.';
  if (account.reason === 'cli_missing') return 'claude CLI not on PATH. Install Claude Code from claude.com/claude-code.';
  if (account.reason === 'probe_unavailable') return 'Claude Code login state is only probed by the primary instance.';
  if (account.reason === 'probe_timeout') return 'claude auth status timed out. Try again.';
  return 'claude auth status failed' + (account.detail ? ': ' + account.detail : '.');
}

async function probeAnthropicOauthProxy() {
  const proxyStatus = await S.oauthProxySupervisor.status();
  if (!proxyStatus.running) {
    return { ok: false, error: 'OAuth proxy is not running yet. Save the Anthropic card to start it, then test again.', proxy_status: proxyStatus, remediation: 'save_provider' };
  }
  const port = proxyStatus.port;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 20,
        messages: [{ role: 'user', content: 'reply with the literal string OK and nothing else' }],
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) {
      const txt = await r.text().catch(() => '');
      return { ok: false, error: `Proxy returned ${r.status}: ${txt.slice(0, 250)}`, proxy_status: proxyStatus };
    }
    const d = await r.json();
    const reply = (d.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    return {
      ok: reply.length > 0,
      model: d.model || 'claude-haiku-4-5',
      reply: reply.slice(0, 50),
      proxy_status: proxyStatus,
    };
  } catch (err) {
    return { ok: false, error: 'Proxy probe failed: ' + err.message, proxy_status: proxyStatus };
  }
}

function _writeEnvTransportConfig(values) {
  const envPath = S.resolveEnvFilePath({ repoRoot: S.resolveRepoRoot(S.__dirname), dataDir: S.CONFIG_DIR });
  S.writeEnvTransportConfig(values, { envPath });
}

function _canonicalOriginStatus(req, extra = {}) {
  let manifest = extra.manifest;
  if (!manifest) {
    try {
      manifest = refreshSession._buildInstanceManifest(null, Math.floor((Date.now() - S._ctmStartTime) / 1000));
    } catch {
      manifest = {};
    }
  }
  const allowedOrigins = extra.allowedOrigins || S.parseAllowedOrigins(S.serverConfig.CTM_ALLOWED_ORIGINS || '');
  return S.buildCanonicalOriginStatus({
    env: process.env,
    manifest,
    allowedOrigins,
    currentOrigin: extra.currentOrigin || (req ? S.requestOrigin(req) : ''),
  });
}

async function _transportNetworkStatus(req) {
  const allowedOrigins = S.parseAllowedOrigins(S.serverConfig.CTM_ALLOWED_ORIGINS || '');
  return {
    ...S.platformService.hostRuntimeInfo({ platform: process.platform, env: process.env }),
    host: S.HOST,
    requested_host: S.serverConfig.CTM_HOST || '127.0.0.1',
    port: S.PORT,
    scheme: S._tlsConfig.enabled ? 'https' : 'http',
    current_origin: S.requestOrigin(req),
    canonical_origin: _canonicalOriginStatus(req, { allowedOrigins }),
    candidates: S.getBindHostCandidates(),
    tls: {
      enabled: !!S._tlsConfig.enabled,
      configured: !!(S.serverConfig.CTM_TLS_CERT && S.serverConfig.CTM_TLS_KEY),
      cert_path: S.serverConfig.CTM_TLS_CERT || '',
      key_path: S.serverConfig.CTM_TLS_KEY || '',
    },
    allowed_origins: allowedOrigins,
    microsoft_dev_tunnel: await S.detectMicrosoftDevTunnelSetup({ configDir: S.CONFIG_DIR, port: S.PORT }),
    tailscale: await S.detectTailscaleSetup({ configDir: S.CONFIG_DIR, port: S.PORT }),
    cloudflare_access: S.cloudflareAccessVerifier.publicConfig(),
    cloudflare_automation: await S.detectCloudflaredSetup({ configDir: S.CONFIG_DIR, port: S.PORT }),
  };
}

function _readSetupJsonBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    let body = '';
    let bodyLen = 0;
    req.on('data', (c) => {
      bodyLen += c.length;
      if (bodyLen > maxBytes) {
        reject(new Error('Request body too large.'));
        req.destroy();
        return;
      }
      body += c;
    });
    req.on('error', reject);
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch (err) {
        reject(err);
      }
    });
  });
}

function _applyTransportEnvValues(envValues) {
  _writeEnvTransportConfig(envValues);
  for (const [key, value] of Object.entries(envValues)) {
    S.serverConfig.override(key, value || undefined, 'transport-config-write'); // Seam, never process.env directly
  }
  S.cloudflareAccessVerifier.configure(process.env);
  S.cloudflareAccessVerifier.prime().catch(() => {});
}

function _transportEnvValuesFromInput(data) {
  return S.transportEnvValuesFromInput(data, process.env);
}

function _scheduleTransportRestart() {
  setTimeout(async () => {
    try {
      S._ctmDbClosingForProcessExit = true; // nothing on the serving path may write past the door
      const dbExit = await checkpointWal._closeDbForProcessExit('transport-config-change'); _exitForLaunchdRestart('transport-config-change', null, { dbClose: S._dbCloseOutcome(dbExit) });
    } catch (e) { // A throwing close still leaves through the ONE door with honest evidence, never via unhandledRejection -> _fatalShutdown (no marker, no kickstart)
      console.error('[restart] transport-config-change db close threw: ' + e.message); _exitForLaunchdRestart('transport-config-change', null, { dbClose: 'post_failed' });
    }
  }, 1000);
}

// launchd's KeepAlive(SuccessfulExit:false) is unreliable at respawning our exit-42 — it
// frequently PARKS the job, leaving every API/UI restart with no recovery (the recurring
// "restart failed: CTM stays down"). So actively re-launch ourselves: a detached, unref'd
// helper that outlives our exit, waits for us to actually go down, gives launchd a brief
// chance to respawn on its own (no double-start when KeepAlive does work), and only then
// `launchctl kickstart`s the job. Gated to the launchd-managed instance (CTM_MANAGED_BY_LAUNCHD=1)
// so a /ctm-dev process never touches com.memda.server; the label + port are overridable so an
// isolated instance can be restart-tested end to end.
function _ctmManagedLaunchdLabel() {
  const rawLabel = process.env.CTM_LAUNCHD_LABEL || 'com.memda.server';
  return /^[A-Za-z0-9._-]+$/.test(rawLabel) ? rawLabel : 'com.memda.server';
}

function _spawnDetachedRestartKickstart(receipt = null) {
  const label = _ctmManagedLaunchdLabel();
  const port = String(Number.parseInt(process.env.CTM_PORT, 10) || 3456);
  let uid = '';
  try { uid = String(process.getuid() >>> 0); } catch {}
  // The recovery script (lib/launchd-recovery.js) outlives our exit and, after a grace window
  // with no health response, EITHER kickstarts a parked-but-loaded job OR bootstraps an
  // UNLOADED one (the bare-bootout / botched-plist-reload case that previously left CTM dead
  // forever — kickstart can't revive a job that no longer exists). A no-respawn sentinel
  // suppresses it for intentional teardowns. Label/port/uid overridable so /ctm-dev (or a
  // throwaway label) can exercise it without touching com.memda.server.
  // Hand the recovery script the OLD pid + its start time so a process that declared
  // exit and stayed alive is force-killed by an external supervisor, plus the
  // restartId/ledger so that kill is a recorded `old_process_force_killed` stage rather than a
  // silent one. The script validates each of these before it reaches /bin/sh.
  const script = S.buildRestartRecoveryScript({
    port,
    uid,
    label,
    plistPath: S.plistPathForLabel(label),
    sentinelPath: S.noRespawnSentinelPath(),
    oldPid: process.pid,
    restartId: receipt?.restartId || '',
    ledgerPath: S._restartLedger.restartLedgerPath(),
  });
  const child = require('child_process').spawn('/bin/sh', ['-c', script], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
}

// Sessions with a turn open or background work at shutdown -- the only ones whose
// restore may legitimately be flagged "interrupted by restart" at the next boot.
function _collectInFlightSessionsForShutdown(now = Date.now()) {
  const out = [];
  for (const session of S.sessions.values()) {
    if (!session || session._restoreDeferred) continue;
    let background = null;
    try { background = markServer._standupLiveStatusWithReasonForSession(session, now)?.verdict?.background || null; } catch { /* expected: a ledger read failure must not hide the turn-open signal */ }
    const hasBackground = Array.isArray(background) ? background.length > 0 : !!background;
    if (session._activeTurnOpen !== true && !hasBackground) continue;
    out.push({ id: session.id, since: session._activeTurnStartedAt || null, source: session._activeTurnSource || (hasBackground ? 'background' : '') });
  }
  return out;
}

async function _exitForLaunchdRestart(reason, restartReceipt = null, { dbClose = 'clean' } = {}) {
  const restartStack = String(new Error('launchd-restart').stack || '').replace(/\s+/g, ' ').slice(0, 2000);
  const caller = restartStack.split(' at ')[2] || 'unknown';
  const restartLedger = S._restartLedger;
  const receipt = restartReceipt || restartLedger.beginRestartReceipt({
    method: 'api', requester: { source: 'internal' }, reason,
    guardVerdict: { blocked: false, blockers: [] }, build: S._bootBuildSha, oldPid: process.pid,
  });
  console.error(`[restart] exit-for-launchd reason=${String(reason || 'unknown')} caller=${caller} stack=${restartStack} dbClose=${dbClose}`);
  // The clean-shutdown marker is written first -- if CTM dies after it
  // (SIGKILL, OOM, crash), the next boot still sees a clean, attributed
  // restart rather than logging prev=unclean and ledgering a spurious
  // launchd-respawn entry. This exit-42 path does NOT stop
  // Memda; the daemon outlives the restart and the next CTM adopts it by pid
  // (shutdown() and the explicit restart-all keep their Memda stop).
  let inFlight;
  try { inFlight = _collectInFlightSessionsForShutdown(); } catch { inFlight = undefined; /* expected: exit must never be blocked; marker omits inFlight */ }
  restartLedger.writeCleanShutdownMarker({
    exitCode: 42, reason: String(reason || 'unknown'), restartId: receipt?.restartId,
    oldPid: process.pid, request: receipt?.request || null, trace: receipt?.request?.trace || null, dbClose, inFlight,
  });
  restartLedger.appendRestartReceiptStage(receipt?.restartId, 'old_process_exiting', {
    oldPid: process.pid, build: S._bootBuildSha, exitCause: 'exit-42', trace: receipt?.request?.trace || null,
  });
  // Once the database is closed cleanly (every caller closes it before this call), stop vouching
  // for this dataDir BEFORE the kickstart below can start a successor, so a CTM that boots while this
  // process is still finishing its exit is not refused with 75. Never released while the DB may still
  // be open (a non-clean close SIGKILLs below; the record then names a dead pid and reads as not held).
  if (dbClose === 'clean') {
    try { await instanceLock.releaseInstanceLock(); }
    catch (e) { try { console.error('[restart] instance-lock release failed:', e.message); } catch { /* expected: exit must never be blocked */ } }
  }
  if (S.isLaunchdManagedPrimary()) {
    try { _spawnDetachedRestartKickstart(receipt); }
    catch (e) { try { console.error('[restart] self-kickstart spawn failed:', e.message); } catch {} }
  }
  // One synchronous line measuring N before the exit. The watch handle count was
  // never exposed anywhere, so the first restart after this deploys is what resolves it.
  try {
    const s = S._watchWorkerClient.getDefaultWatchClient().stats();
    console.error(`[restart] exit-watchers live=${s.live} opened=${s.opened} closed=${s.closed} childPid=${s.childPid || 0}`);
  } catch { /* expected: exit must never be blocked by a diagnostics read */ }
  // SIGKILL the watch child before the exit call. process.exit() joins worker_threads Workers
  // synchronously and a Worker's teardown closes every fs.watch handle one at a time
  // — that is the exit wedge. A killed child is reclaimed by the kernel
  // with no per-handle close. No IPC, no wait, safe when no child was ever started.
  try { S._watchWorkerClient.getDefaultWatchClient().killForExit(); } catch { /* expected: exit must never be blocked */ }
  if (dbClose !== 'clean') { process.kill(process.pid, 'SIGKILL'); return; } // Never exit() past a non-clean close
  // The setTimeout(() => process.kill(pid,'SIGKILL'), 200) that used to sit here is deleted —
  // a timer callback needs the main loop to turn and process.exit(42) below never returns to it,
  // so it could never run. killForExit() above is the real door.
  process.exit(42);
}

function _mergeCloudflareTransportEnv(cfEnv, origin) {
  return S.mergeCloudflareTransportEnv(cfEnv, origin, process.env);
}

function _mergeAllowedOriginTransportEnv(origin) {
  return S.mergeAllowedOriginTransportEnv(origin, process.env);
}

async function _noteMicrosoftTunnelOrigin(origin, reason = '') {
  if (!origin) return;
  const previous = S._lastMicrosoftTunnelOrigin;
  S._lastMicrosoftTunnelOrigin = origin;
  if (!previous || previous === origin) return;
  await S.appendManagedTunnelHostEvent({ type: 'url_rotated', detail: `${previous} → ${origin}` }, { configDir: S.CONFIG_DIR });
  console.log(`  Microsoft dev tunnel URL ROTATED (${reason}): ${previous} → ${origin} — paired phones need a re-pair`);
  try {
    const payload = JSON.stringify({
      type: 'transport-origin-rotated',
      method: 'microsoft',
      previous_origin: previous,
      origin,
      mobile_url: `${origin}/m/`,
    });
    for (const client of S.wss.clients) if (client.readyState === 1) wsOutbound._wsSend(client, payload);
  } catch {}
}

async function _runMicrosoftTunnelRecovery(reason = 'manual') {
  if (S._microsoftTunnelWatchdogRunning) {
    return { ok: true, skipped: true, reason: 'already_running' };
  }
  S._microsoftTunnelWatchdogRunning = true;
  try {
    const result = await S.microsoftTunnelWorkerClient.request({
      configDir: S.CONFIG_DIR,
      port: S.PORT,
      checkCredential: reason !== 'login-restored',
      checkCredentialIfDue: reason === 'watchdog',
      repairAccess: reason === 'manual' || reason === 'startup' || reason === 'login-restored',
      verifyPublicAccess: reason === 'manual' || reason === 'startup' || reason === 'wake-drift' || reason === 'login-restored' || reason === 'watchdog',
      verifyPublicAccessIfDue: reason === 'watchdog',
    });
    const origin = result.managed_tunnel && result.managed_tunnel.origin;
    if (result.ok && result.managed_tunnel?.running && origin) {
      S.microsoftTunnelLogLatch.onHealthy(); // healthy again — the next failure must be spoken
      _applyTransportEnvValues(_mergeAllowedOriginTransportEnv(origin));
      await _noteMicrosoftTunnelOrigin(origin, reason);
      if (result.recovered) {
        // A recovery can restart the host and flip the public URL — the memoized probes must not
        // keep serving the pre-recovery origin.
        _invalidateGoliveProbes();
        console.log(`  Microsoft dev tunnel recovered (${reason}): ${origin}`);
      }
    } else if (!result.ok) {
      if (result.error || result.reason === 'management_backoff' || result.reason === 'tunnel_quota_blocked') {
        S.microsoftTunnelLogLatch.onFailure(result, reason);
      }
    } else if (result.ok) {
      S.microsoftTunnelLogLatch.onHealthy(); // healthy again — the next failure must be spoken
    }
    return result;
  } finally {
    S._microsoftTunnelWatchdogRunning = false;
  }
}

function _startMicrosoftTunnelWatchdog() {
  if (S._microsoftTunnelWatchdogTimer) return;
  const intervalMs = Number(process.env.CTM_MS_TUNNEL_WATCHDOG_INTERVAL_MS || S.WATCHDOG_CHECK_INTERVAL_MS);
  const driftMs = Number(process.env.CTM_MS_TUNNEL_WAKE_DRIFT_MS || S.WATCHDOG_WAKE_DRIFT_MS);
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
  S._microsoftTunnelWatchdogLastTick = Date.now();
  S._microsoftTunnelWatchdogTimer = S._perfTracker.namedInterval('timer:microsoft-tunnel-watchdog', () => {
    const now = Date.now();
    const elapsed = now - S._microsoftTunnelWatchdogLastTick;
    S._microsoftTunnelWatchdogLastTick = now;
    const reason = elapsed > intervalMs + driftMs ? 'wake-drift' : 'watchdog';
    _runMicrosoftTunnelRecovery(reason).catch((err) => {
      console.log(`  Microsoft dev tunnel watchdog failed: ${err.message}`);
    });
  }, intervalMs);
  if (typeof S._microsoftTunnelWatchdogTimer.unref === 'function') {
    S._microsoftTunnelWatchdogTimer.unref();
  }
}

// --- Go-Live Wizard ----------------------------------------------------
// lib/golive-plan.js is a pure state machine with no subsystem knowledge of
// its own — everything below wires it to the real
// collaborators server.js already owns.

// On a fresh Linux box `devtunnel` may live at ~/bin/devtunnel and
// not be on the service's PATH (the aka.ms installer script drops it there).
// Only Linux needs this — the darwin plan resolves 'devtunnel' bare via
// Homebrew's PATH.
function _devtunnelExecEnv() {
  if (process.platform !== 'linux') return undefined;
  try {
    const plan = S.platformService.planCliInstall('devtunnel');
    if (plan?.supported && plan.binary_path && plan.binary_path.includes(path.sep)) {
      const dir = path.dirname(plan.binary_path);
      return { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH || ''}` };
    }
  } catch {}
  return undefined;
}

async function _golivePreflightCheckHealth() {
  let ready = false;
  let detail = '';
  try {
    const ctx = await apiInstance._buildHostedRuntimeContext();
    ready = !S._isShuttingDown && !!ctx.hostedReadiness?.ok && !!ctx.instance?.ctm?.running;
    if (!ready) detail = S._isShuttingDown ? 'CTM is draining for restart.' : 'CTM readiness check (/readyz) is not passing.';
  } catch (e) {
    detail = `readyz check failed: ${e.message || e}`;
  }
  return { ok: ready, livez_ok: true, readyz_ok: ready, detail };
}

function _golivePreflightAuditListeners() {
  const requested = String(S.BIND_POLICY.requested || '').trim().toLowerCase();
  const wildcardRequested = requested === '0.0.0.0' || requested === '::' || requested === '*';
  return {
    ok: !wildcardRequested,
    detail: wildcardRequested
      ? `CTM_HOST requested a wildcard bind (${S.BIND_POLICY.requested}); refused at startup, running on ${S.BIND_POLICY.effective} instead.`
      : `Effective bind: ${S.BIND_POLICY.effective}`,
    wildcard_binds: wildcardRequested ? [S.BIND_POLICY.requested] : [],
    bind_policy: S.BIND_POLICY,
  };
}

function _goliveOriginDeps() {
  return {
    getStatus: () => _canonicalOriginStatus(null, {}),
    writeLock: async (status) => {
      if (!status?.origin) return { ok: false, error: 'no_canonical_origin_to_lock' };
      _applyTransportEnvValues(_mergeAllowedOriginTransportEnv(status.origin));
      _scheduleTransportRestart();
      return { ok: true, restart_scheduled: true, origin: status.origin };
    },
  };
}

// The wizard's tunnel method, passed as a function so a mid-wizard
// method switch (user enables Cloudflare Access, which updates process.env
// at runtime) takes effect without a restart — resolveTunnelDeps calls it
// on every verify/run.
function _goliveSelectedMethod() {
  const enabled = String(process.env.CTM_CF_ACCESS_ENABLED || '').toLowerCase();
  const required = String(process.env.CTM_CF_ACCESS_REQUIRED || '').toLowerCase();
  if (enabled === '1' || enabled === 'true' || required === '1' || required === 'true') return 'cloudflare';
  return 'devtunnel';
}
function _invalidateGoliveProbes() {
  S._goliveProbeMemo.invalidate();
  S._golivePlanCache = null;
}

function _cacheGolivePlan(plan) {
  S._golivePlanCache = plan;
  const failed = plan.steps.filter((s) => s.status === 'failed').map((s) => s.id);
  const verifiedCount = plan.steps.filter((s) => s.status === 'verified' || s.status === 'skipped').length;
  S._goliveManifestSummaryCache = {
    verified: verifiedCount,
    total: plan.steps.length,
    active_step: plan.active_step,
    failed,
    updated_at: new Date().toISOString(),
  };
}

async function _refreshGoliveManifestSummaryCache() {
  try {
    const plan = await S._golivePlan.getPlan();
    _cacheGolivePlan(plan);
  } catch (err) {
    // Best-effort — keep the last-known-good summary rather than blank it out.
    console.error('[golive] manifest summary refresh failed:', err.message || err);
  }
}

// Mirrors hosted-sync-worker.js's _authHeaders (not exported) closely enough
// to reuse the same CTM_SYNC_PEER_TOKEN(S) config for a read-only GET —
// duplicated here rather than editing lib/hosted-sync-worker.js.
function _goliveSyncPeerAuthHeaders() {
  const env = process.env;
  const peerId = String(env.CTM_INSTANCE_ID || env.CTM_INSTANCE_TAG || env.HOSTNAME || '').trim();
  let token = String(env.CTM_SYNC_PEER_TOKEN || '').trim();
  if (!token && env.CTM_SYNC_PEER_TOKENS && peerId) {
    const raw = String(env.CTM_SYNC_PEER_TOKENS || '').trim();
    try {
      if (raw.startsWith('{')) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed[peerId]) token = String(parsed[peerId]).trim();
      } else {
        for (const part of raw.split(',')) {
          const [id, ...rest] = part.split('=');
          if (String(id || '').trim() === peerId) { token = rest.join('=').trim(); break; }
        }
      }
    } catch { /* best-effort */ }
  }
  if (!token) return null;
  return { Authorization: `Bearer ${token}`, ...(peerId ? { 'X-CTM-Sync-Peer': peerId } : {}), Accept: 'application/json' };
}

/** The origin (`protocol//host`) of a stored url, '' when it is not an http(s) url. */
function _goliveOriginOf(value) {
  try {
    const parsed = new URL(String(value || ''));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return ''; // expected: an unparsable stored address matches no row
  }
}

/**
 * The registry ROW this env-configured sync
 * peer maps to — by instance id, else by the url's origin against the row's own `url`/`urls`. The rows
 * come from the SAME cached, control-safe list every other reader uses (`S.dbModule.listMachineRows`,
 * the list lib/peer-row-fetch.js pins against): never a bare SQL read, and no row ⇒ null.
 */
function _goliveRegistryRowFor(peer) {
  try {
    const rows = S && S.dbModule && typeof S.dbModule.listMachineRows === 'function' ? (S.dbModule.listMachineRows() || []) : [];
    const instanceId = String((peer && peer.instanceId) || '');
    const origin = _goliveOriginOf(peer && peer.url);
    if (!instanceId && !origin) return null;
    return rows.find((row) => {
      if (!row) return false;
      if (instanceId && String(row.instanceId || '') === instanceId) return true;
      if (!origin) return false;
      const rowUrls = [row.url, ...(Array.isArray(row.urls) ? row.urls : [])];
      return rowUrls.some((value) => _goliveOriginOf(value) === origin);
    }) || null;
  } catch {
    return null; // expected: an unreadable registry resolves no row (the dial stays unpinned)
  }
}

async function _fetchGolivePeerSummary(peer) {
  const entry = { instance_id: peer.instanceId || '', url: peer.url, available: false, address: `${peer.url}/#setup` };
  const headers = _goliveSyncPeerAuthHeaders();
  if (!headers) {
    entry.note = 'sync peer token not configured; cannot read peer status';
    return entry;
  }
  // A peer that maps to a registry row is dialled through the ONE process-wide row-PINNED fetch
  // (`S.peerRowFetch`, lib/peer-row-fetch.js — server/init/01.js wires it), so a self-signed LAN row
  // works and the row's own pin is enforced. Only an env peer with NO row keeps the direct fetch.
  const row = _goliveRegistryRowFor(peer);
  const pinnedFetch = row && typeof S.peerRowFetch === 'function' ? (url, init) => S.peerRowFetch(url, init) : null;
  if (!pinnedFetch) entry.unpinned = true;
  const fetchImpl = pinnedFetch || fetch;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), GOLIVE_PEER_FETCH_TIMEOUT_MS) : null;
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetchImpl(`${peer.url}/api/sync/manifest`, { method: 'GET', headers, signal: controller ? controller.signal : undefined });
    if (!res.ok) {
      entry.note = `peer manifest fetch returned ${res.status}`;
      return entry;
    }
    const body = await res.json().catch(() => ({}));
    const manifest = body && (body.manifest || body.instance || body);
    if (!manifest) {
      entry.note = 'peer manifest empty';
      return entry;
    }
    entry.instance_id = entry.instance_id || manifest.instanceId || '';
    const host = manifest.executionHost || {};
    entry.display_name = host.displayName || host.hostLabel || host.hostname || entry.instance_id;
    entry.hostname = host.hostname || '';
    if (manifest.golive) {
      entry.golive = manifest.golive;
      entry.available = true;
    } else {
      entry.note = 'no go-live data yet';
    }
    return entry;
  } catch (err) {
    entry.note = `peer unreachable: ${err.message || err}`;
    return entry;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function _refreshGolivePeersSummaryCache() {
  let peers = [];
  try {
    peers = S.parseSyncPeers(process.env);
  } catch (err) {
    console.error('[golive] peer list parse failed:', err.message || err);
    return;
  }
  if (!peers.length) {
    S._golivePeersSummaryCache = [];
    return;
  }
  try {
    S._golivePeersSummaryCache = await Promise.all(peers.map((peer) => _fetchGolivePeerSummary(peer)));
  } catch (err) {
    console.error('[golive] peer summary refresh failed:', err.message || err);
  }
}
exports.probeModel = probeModel;
exports.claudeCliAccountError = claudeCliAccountError;
exports.probeAnthropicOauthProxy = probeAnthropicOauthProxy;
exports._writeEnvTransportConfig = _writeEnvTransportConfig;
exports._canonicalOriginStatus = _canonicalOriginStatus;
exports._transportNetworkStatus = _transportNetworkStatus;
exports._readSetupJsonBody = _readSetupJsonBody;
exports._applyTransportEnvValues = _applyTransportEnvValues;
exports._transportEnvValuesFromInput = _transportEnvValuesFromInput;
exports._scheduleTransportRestart = _scheduleTransportRestart;
exports._ctmManagedLaunchdLabel = _ctmManagedLaunchdLabel;
exports._spawnDetachedRestartKickstart = _spawnDetachedRestartKickstart;
exports._collectInFlightSessionsForShutdown = _collectInFlightSessionsForShutdown;
exports._exitForLaunchdRestart = _exitForLaunchdRestart;
exports._mergeCloudflareTransportEnv = _mergeCloudflareTransportEnv;
exports._mergeAllowedOriginTransportEnv = _mergeAllowedOriginTransportEnv;
exports._noteMicrosoftTunnelOrigin = _noteMicrosoftTunnelOrigin;
exports._runMicrosoftTunnelRecovery = _runMicrosoftTunnelRecovery;
exports._startMicrosoftTunnelWatchdog = _startMicrosoftTunnelWatchdog;
exports._devtunnelExecEnv = _devtunnelExecEnv;
exports._golivePreflightCheckHealth = _golivePreflightCheckHealth;
exports._golivePreflightAuditListeners = _golivePreflightAuditListeners;
exports._goliveOriginDeps = _goliveOriginDeps;
exports._goliveSelectedMethod = _goliveSelectedMethod;
exports._invalidateGoliveProbes = _invalidateGoliveProbes;
exports._cacheGolivePlan = _cacheGolivePlan;
exports._refreshGoliveManifestSummaryCache = _refreshGoliveManifestSummaryCache;
exports._goliveSyncPeerAuthHeaders = _goliveSyncPeerAuthHeaders;
exports._fetchGolivePeerSummary = _fetchGolivePeerSummary;
exports._refreshGolivePeersSummaryCache = _refreshGolivePeersSummaryCache;
