'use strict';
const S = require('../state');
const getMcp = require('../parts/01-get-mcp');
const path = require('node:path');
const http = require('node:http');
const { forkExecArgv } = require('@memda/shared/worker-heap-options');
const DEFAULT_BACKOFF_BASE_MS = 1000;
const DEFAULT_STATUS_FETCH_TIMEOUT_MS = 500;
const DEFAULT_ADOPT_PROBE_TIMEOUT_MS = 300;
const DEFAULT_ADOPT_STATUS_TIMEOUT_MS = 500;
const DEFAULT_ADOPT_ACTION_TIMEOUT_MS = 500;
const DEFAULT_ADMIN_SHUTDOWN_TIMEOUT_MS = 2000;
const DEFAULT_PORT_CLOSE_POLL_MS = 5000;
const DEFAULT_ADOPTED_HEALTH_POLL_MS = 5000;
const STDERR_TAIL_MAX_BYTES = 2048;



// Supervision
// client for the MCP gateway sidecar (packages/agent/workers/mcp-gateway-process.js).
// Lifecycle shape CLONED from packages/agent/lib/telemetry-process-client.js (fork,
// ready-timeout, IPC) with two deliberate differences:
//   1. The gateway is LONG-LIVED once started — this client never idle-
//      retires it (its downstream MCP children idle-retire themselves
//      separately).
//   2. On an unexpected exit, this client auto-restarts the gateway with
//      exponential backoff (capped ~30s), resetting the backoff once the
//      child has stayed up for 60s.
// Tool traffic never crosses this client or its IPC channel — clients hit
// the gateway's own HTTP port directly. IPC here is supervision-only:
// {type:'ready', port}, {type:'shutdown'}.



{ const __split_t = require('node:child_process'); S.fork = __split_t.fork; }
{ const __split_t = require('../../mcp-gateway-generation'); S.expectedGenerationFor = __split_t.expectedGenerationFor; S.resolveConfigPathFor = __split_t.resolveConfigPathFor; }
// A forked gateway moves into its own systemd scope so a CTM restart cannot reap
// it. Memda already requires CTM modules directly.
{ const __split_t = require('@memda/ctm/lib/systemd-scope'); S.moveToOwnScope = __split_t.moveToOwnScope; }
// Boot-instrumentation log helpers — see mcp-gateway-survivor.js's
// own doc comment for why these live there instead of inline here.
{ const __split_t = require('../../mcp-gateway-survivor'); S.logProbeOutcome = __split_t.logProbeOutcome; S.noteFork = __split_t.noteFork; S.noteReady = __split_t.noteReady; S.logAdoptedHeartbeatMiss = __split_t.logAdoptedHeartbeatMiss; S.logRestartScheduled = __split_t.logRestartScheduled; S.logScopeMove = __split_t.logScopeMove; }
// Admin/health HTTP helpers, extracted out of this
// file (see mcp-gateway-admin-http.js's own doc comment) purely to keep
// this file under its file-size ratchet.
{ const __split_t = require('../../mcp-gateway-admin-http'); S.defaultAdminTokenFile = __split_t.defaultAdminTokenFile; S.readAdminToken = __split_t.readAdminToken; S.probeHealthz = __split_t.probeHealthz; S.postAdmin = __split_t.postAdmin; }
{ const __split_t = require('../../mcp-gateway-env'); S.isGatewayDisabled = __split_t.isGatewayDisabled; S.resolvePort = __split_t.resolvePort; S.isSurviveEnabled = __split_t.isSurviveEnabled; S.extractStderrExcerpt = __split_t.extractStderrExcerpt; }

S.DEFAULT_STARTUP_TIMEOUT_MS = 30 * 1000;

S.DEFAULT_BACKOFF_MAX_MS = 30 * 1000;
S.HEALTHY_RESET_AFTER_MS = 60 * 1000;

// Deliberately tight — a probe is only ever worth doing against a
// LOOPBACK sibling process; a slow/hung answer here must not make a normal
// boot (nothing listening -> ECONNREFUSED, effectively instant) noticeably
// slower than before the probe existed.









S.McpGatewayClient = class McpGatewayClient {
  constructor(options = {}) {
    this.workerPath = options.workerPath
      || path.join(S.__dirname, '..', 'workers', 'mcp-gateway-process.js');
    this.env = options.env || process.env;
    this.configPath = options.configPath || this.env.MEMDA_MCP_GATEWAY_CONFIG || '';
    this.startupTimeoutMs = Math.max(
      100,
      Number(options.startupTimeoutMs ?? this.env.MEMDA_MCP_GATEWAY_START_TIMEOUT_MS)
        || S.DEFAULT_STARTUP_TIMEOUT_MS,
    );
    this.backoffBaseMs = Number(options.backoffBaseMs) || DEFAULT_BACKOFF_BASE_MS;
    this.backoffMaxMs = Number(options.backoffMaxMs) || S.DEFAULT_BACKOFF_MAX_MS;
    this.healthyResetAfterMs = Number(options.healthyResetAfterMs) || S.HEALTHY_RESET_AFTER_MS;
    // Test seam for the soak test to inject a counting fork
    // wrapper without monkeypatching node:child_process.
    this.forkImpl = typeof options.forkImpl === 'function' ? options.forkImpl : S.fork;
    // Test seam for the systemd scope move in _spawn() — the real
    // one shells out to busctl, so unit tests inject a spy instead.
    this.moveToOwnScope = typeof options.moveToOwnScope === 'function' ? options.moveToOwnScope : S.moveToOwnScope;

    // Gateway-orphan-survival + adoption. `this` (the client)
    // is the source of truth for whether the flag is on — the SAME env is
    // passed through to the forked worker (see childEnv in _spawn()) so the
    // two sides never disagree.
    this.surviveEnabled = S.isSurviveEnabled(this.env);
    // null => derive per operation from the concrete port in play (see
    // _adminTokenFileFor) so the path always matches the worker's own default.
    this.adminTokenFile = options.adminTokenFile || null;
    this._adopted = false;
    this._adoptedWatchTimer = null;
    this._eaddrinuseAdoptAttempted = false;
    this.adoptProbeTimeoutMs = Number(options.adoptProbeTimeoutMs) || DEFAULT_ADOPT_PROBE_TIMEOUT_MS;
    this.adoptStatusTimeoutMs = Number(options.adoptStatusTimeoutMs) || DEFAULT_ADOPT_STATUS_TIMEOUT_MS;
    this.adoptActionTimeoutMs = Number(options.adoptActionTimeoutMs) || DEFAULT_ADOPT_ACTION_TIMEOUT_MS;
    this.adminShutdownTimeoutMs = Number(options.adminShutdownTimeoutMs) || DEFAULT_ADMIN_SHUTDOWN_TIMEOUT_MS;
    this.portClosePollMs = Number(options.portClosePollMs) || DEFAULT_PORT_CLOSE_POLL_MS;
    this.adoptedHealthPollMs = Number(options.adoptedHealthPollMs) || DEFAULT_ADOPTED_HEALTH_POLL_MS;

    this.child = null;
    this.startPromise = null;
    this.stopped = false;
    this.restartTimer = null;
    this.healthyTimer = null;
    this.failureStreak = 0;
    this.state = {
      running: false,
      pid: null,
      port: null,
      restarts: 0,
      lastError: null,
      // Mirrors the worker's runtime.configMissing/configError/
      // reloadCount from its 'ready'/'status' IPC messages, so /healthz's
      // gatewayConfig field can report the same signal /_status would
      // without an extra HTTP round trip per probe.
      configMissing: null,
      configError: null,
      reloadCount: 0,
      // True when this.state.pid/port describe a process this
      // client ADOPTED rather than forked itself (no `this.child` handle).
      adopted: false,
    };
  }

  _disabled() {
    return S.isGatewayDisabled(this.env);
  }

  async start() {
    if (this._disabled()) return;
    this.stopped = false;
    if (this._adopted && this.state.running) return;
    if (this.child?.connected && this.state.running) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this._startInternal();
    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  // Probe-and-adopt happens BEFORE the first fork of a boot
  // sequence. A restart-loop refork (post-ready exit -> _scheduleRestart ->
  // start()) also flows back through here, which is intentional and cheap:
  // by then nothing should be listening (this client's own child just
  // died), so the healthz probe below resolves via an immediate
  // ECONNREFUSED rather than waiting out its timeout.
  async _startInternal() {
    if (this.surviveEnabled) {
      const port = this.state.port || S.resolvePort(this.env);
      const result = await this._probeAndAdopt(port);
      S.logProbeOutcome({ adopted: result.adopted, reason: result.reason, pid: this.state.pid });
      if (result.adopted) return;
    }
    return this._spawn();
  }

  _spawn() {
    this._eaddrinuseAdoptAttempted = false;
    return new Promise((resolve, reject) => {
      const childEnv = { ...this.env, MEMDA_PROCESS_ROLE: 'memda-mcp-gateway-process', MEMDA_BRAIN_OPEN: 'readonly' };
      const args = this.configPath ? [this.configPath] : [];
      // Stderr is now piped (was 'inherit') so this client can keep a
      // rolling tail for the "exited before ready" error message below —
      // still forwarded to this process's own stderr (see the 'data'
      // listener) so nothing about visible output changes for a human
      // watching the parent process's stderr.
      const child = this.forkImpl(this.workerPath, args, {
        cwd: path.join(S.__dirname, '..'),
        env: childEnv,
        stdio: ['ignore', 'inherit', 'pipe', 'ipc'],
        serialization: 'json',
        execArgv: forkExecArgv('memda.mcpGateway', []),
      });
      this.child = child;
      // The gateway is a SURVIVOR — move it into its own
      // systemd scope before anything can stop ctm.service. Fire-and-forget:
      // never blocks 'ready', never throws, outcome always logged (off systemd
      // it resolves to moved=false reason='not-systemd').
      this.moveToOwnScope(child.pid, { label: 'mcp-gateway' })
        .then((r) => S.logScopeMove({ pid: child.pid, moved: !!(r && (r.ok || r.moved)), reason: r && (r.reason || r.code) || '' }))
        .catch((e) => S.logScopeMove({ pid: child.pid, moved: false, reason: String((e && e.message) || e) })); // REPORT: a rejected scope move is never fatal — the gateway still becomes ready
      S.noteFork(this, child.pid);
      let settled = false;
      let startupTimer = null;
      let stderrTail = '';
      if (child.stderr) {
        child.stderr.on('data', (chunk) => {
          try { process.stderr.write(chunk); } catch { /* expected: best-effort passthrough; a write failure must never affect the rolling tail below */ }
          stderrTail = (stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_MAX_BYTES);
        });
      }

      const fail = (error) => {
        if (settled) return;
        settled = true;
        if (startupTimer) clearTimeout(startupTimer);
        if (this.child === child) this.child = null;
        this.state = { ...this.state, running: false, pid: null, lastError: error.message };
        try { child.kill('SIGKILL'); } catch { /* expected: child may already be dead/unreachable — reject(error) below is the real signal */ }
        reject(error);
      };

      child.once('error', (error) => fail(error));

      child.on('exit', (code, signal) => {
        if (!settled) {
          // A fast pre-ready exit with the worker's own
          // EADDRINUSE log line on stderr means SOMETHING is already bound
          // to the port — try adopting it ONCE (if it's a live, matching-
          // generation gateway) before falling through to today's failure.
          // `_eaddrinuseAdoptAttempted` bounds this to one attempt per
          // `_spawn()` call so a persistent squatter that fails adoption
          // doesn't loop here — it falls through to fail() -> the normal
          // backoff-refork cycle exactly as before.
          const looksLikeAddrInUse = code === 1 && /EADDRINUSE|already in use/i.test(stderrTail);
          if (this.surviveEnabled && looksLikeAddrInUse && !this._eaddrinuseAdoptAttempted) {
            this._eaddrinuseAdoptAttempted = true;
            const port = this.state.port || S.resolvePort(this.env);
            this._probeAndAdopt(port).then((result) => {
              if (settled) return;
              if (result.adopted) {
                settled = true;
                if (startupTimer) clearTimeout(startupTimer);
                if (this.child === child) this.child = null;
                this._armHealthyReset();
                resolve();
                return;
              }
              const excerpt = S.extractStderrExcerpt(stderrTail);
              const suffix = excerpt ? ` — ${excerpt}` : '';
              fail(new Error(`Gateway process exited before ready (${code ?? signal ?? 'unknown'})${suffix}`));
            });
            return;
          }
          const excerpt = S.extractStderrExcerpt(stderrTail);
          const suffix = excerpt ? ` — ${excerpt}` : '';
          fail(new Error(`Gateway process exited before ready (${code ?? signal ?? 'unknown'})${suffix}`));
          return;
        }
        if (this.child !== child) return; // already superseded by a later spawn
        this.child = null;
        this.state = { ...this.state, running: false, pid: null };
        this._clearHealthyTimer();
        if (this.stopped) return;
        this._scheduleRestart(new Error(`Gateway process exited (${code ?? signal ?? 'unknown'})`));
      });

      child.on('message', (message) => {
        if (message?.type === 'ready') {
          if (this.child === child) {
            this._adopted = false; // A real fork's own ready always supersedes an earlier adoption
            this.state = {
              ...this.state,
              running: true,
              pid: child.pid || null,
              port: message.port ?? this.state.port,
              lastError: null,
              configMissing: !!message.configMissing,
              configError: message.configError || null,
              adopted: false,
            };
            S.noteReady(this, child.pid, this.state.port);
          }
          if (settled) return;
          settled = true;
          if (startupTimer) clearTimeout(startupTimer);
          this._armHealthyReset();
          resolve();
          return;
        }
        // Post-boot reload pushes {type:'status', ...} — see
        // sendStatus() in workers/mcp-gateway-process.js.
        if (message?.type === 'status' && this.child === child) {
          this.state = {
            ...this.state,
            configMissing: !!message.configMissing,
            configError: message.configError || null,
            reloadCount: Number(message.reloadCount) || 0,
          };
        }
      });

      startupTimer = setTimeout(() => fail(new Error(
        `Gateway process did not become ready within ${this.startupTimeoutMs}ms`,
      )), this.startupTimeoutMs);
      startupTimer.unref?.();
    });
  }

  _armHealthyReset() {
    this._clearHealthyTimer();
    this.healthyTimer = setTimeout(() => {
      this.failureStreak = 0;
    }, this.healthyResetAfterMs);
    this.healthyTimer.unref?.();
  }

  _clearHealthyTimer() {
    if (this.healthyTimer) {
      clearTimeout(this.healthyTimer);
      this.healthyTimer = null;
    }
  }

  // The whole probe-and-adopt decision tree.
  // Returns `{ adopted: true }` on a successful adoption (this.state/this.
  // _adopted are already updated by the time it resolves) or `{ adopted:
  // false }` otherwise — callers (start()/_startInternal(), the EADDRINUSE exit
  // handler) both just check `.adopted` and fall through to a normal fork
  // on false. Never throws: every HTTP step below already swallows its own
  // errors into a falsy/null result.
  _adminTokenFileFor(port) {
    return this.adminTokenFile || S.defaultAdminTokenFile(this.env, port);
  }

  // `reason`: diagnostic sibling of `adopted`, feeds logProbeOutcome() in _startInternal.
  async _probeAndAdopt(port) {
    const healthy = await S.probeHealthz(port, this.adoptProbeTimeoutMs);
    if (!healthy) return { adopted: false, reason: 'no-listener' }; // nothing listening -> fork as today

    const status = await this.fetchStatus({ port, timeoutMs: this.adoptStatusTimeoutMs });
    if (!status) return { adopted: false, reason: 'no-status' }; // answered healthz but not /_status -> treat as not-adoptable

    // The expected generation is derived from the SURVIVOR's
    // own reported closure (rehashed from disk here — its hash is never
    // trusted) plus the config path this client would spawn with. A null
    // result means "not comparable / different code" and is treated exactly
    // like a mismatch: the teardown below shuts the squatter down and we fork.
    const configPath = S.resolveConfigPathFor(this.configPath || null, this.env);
    const expectedGeneration = S.expectedGenerationFor(status, this.workerPath, configPath);
    if (expectedGeneration && status.generation === expectedGeneration) {
      const token = S.readAdminToken(this._adminTokenFileFor(port));
      if (!token) return { adopted: false, reason: 'no-token' }; // can't prove authorization -> fork as today (EADDRINUSE guards the collision)
      const adoptResult = await S.postAdmin(port, '/_admin/adopt', token, this.adoptActionTimeoutMs, { 'X-Memda-Adopter-Pid': String(process.pid) });
      if (!adoptResult || adoptResult.status !== 200) return { adopted: false, reason: 'adopt-rejected' };
      this._adopted = true;
      this.child = null;
      this.state = {
        ...this.state,
        running: true,
        pid: status.pid || null,
        port,
        lastError: null,
        configMissing: !!status.configMissing,
        configError: status.configError || null,
        adopted: true,
      };
      this._armAdoptedHealthWatch(port);
      return { adopted: true, reason: 'adopted' };
    }

    // Generation mismatch: this is a DIFFERENT (stale/incompatible) worker
    // squatting on the port. Ask it to shut down and wait for the port to
    // actually free up before falling through to a normal fork — never
    // fork while the squatter might still be bound (that's just a second
    // guaranteed EADDRINUSE).
    const token = S.readAdminToken(this._adminTokenFileFor(port));
    if (token) {
      const shutdownResult = await S.postAdmin(port, '/_admin/shutdown', token, this.adminShutdownTimeoutMs);
      if (shutdownResult && shutdownResult.status === 200) {
        await this._waitPortClosed(port, this.portClosePollMs);
      }
    }
    return { adopted: false, reason: 'generation-mismatch' };
  }

  // Once adopted, this client has NO child handle and no 'exit'
  // event to tell it the adopted process died — a periodic poll is the only
  // signal. The poll is a HEARTBEAT RE-ADOPT (POST /_admin/adopt), not a bare
  // /_healthz GET, because adoption is HTTP-level: the worker's OS parent is
  // still init (ppid 1), so its ppid watch re-marks it orphaned on every
  // tick and only an adopt call clears the orphan-grace clock. A bare
  // healthz watch would let an ADOPTED gateway hit the grace deadline and
  // self-shutdown every graceMs (~10 min) despite having a live owner. A
  // failed heartbeat folds back into the SAME restart/backoff machinery a
  // forked child's crash would (via _scheduleRestart()), so an adopted
  // gateway's death is recovered exactly like a forked one's.
  _armAdoptedHealthWatch(port) {
    this._clearAdoptedWatch();
    // Replay catch #2: a single missed heartbeat must NOT kill a healthy
    // adoptee. The heartbeat's timer and response callbacks run on THIS owner's
    // event loop — a busy owner whose boot work is deferred for seconds after a
    // fresh Memda spawn can blow a tight budget against a perfectly live gateway,
    // and the "recovery" fork then destroys the adoption it exists to keep.
    // So: a generous per-beat budget (>=2s) and 3 consecutive misses before
    // declaring death. A forked child's crash is still detected instantly via
    // its 'exit' event; only adopted-death detection pays the ~3-poll latency.
    let missStreak = 0;
    const heartbeatTimeoutMs = Math.max(this.adoptActionTimeoutMs, 2000);
    this._adoptedWatchTimer = setInterval(() => {
      if (!this._adopted || this.stopped) { this._clearAdoptedWatch(); return; }
      // postAdmin() never rejects (every failure mode already resolves to
      // null) — no .catch() needed here, so there's nothing to silently
      // swallow (see the silent-catch-lint ceiling this deliberately stays
      // under).
      const token = S.readAdminToken(this._adminTokenFileFor(port));
      S.postAdmin(port, '/_admin/adopt', token, heartbeatTimeoutMs, { 'X-Memda-Adopter-Pid': String(process.pid) }).then((result) => {
        const ok = !!result && result.status === 200;
        if (!this._adopted || this.stopped) return;
        if (ok) { missStreak = 0; return; }
        missStreak += 1;
        if (missStreak < 3) return;
        S.logAdoptedHeartbeatMiss({ port }); // The detection that triggers the restart below
        this._clearAdoptedWatch();
        this._adopted = false;
        this.child = null;
        this.state = { ...this.state, running: false, pid: null, adopted: false };
        this._scheduleRestart(new Error(`Adopted gateway at port ${port} missed ${missStreak} consecutive adopt heartbeats`));
      });
    }, this.adoptedHealthPollMs);
    this._adoptedWatchTimer.unref?.();
  }

  _clearAdoptedWatch() {
    if (this._adoptedWatchTimer) {
      clearInterval(this._adoptedWatchTimer);
      this._adoptedWatchTimer = null;
    }
  }

  // Bounded poll for "the port stopped answering /_healthz" —
  // used both after an admin shutdown request (mismatch-teardown path) and
  // by stop() below. Resolves true the moment it closes, false on timeout
  // (callers treat a timeout as "fork anyway, EADDRINUSE will handle it").
  async _waitPortClosed(port, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const healthy = await S.probeHealthz(port, Math.min(200, timeoutMs));
      if (!healthy) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  _scheduleRestart(error) {
    this.failureStreak += 1;
    this.state = {
      ...this.state,
      restarts: this.state.restarts + 1,
      lastError: error.message,
    };
    const delay = Math.min(
      this.backoffMaxMs,
      this.backoffBaseMs * Math.pow(2, this.failureStreak - 1),
    );
    S.logRestartScheduled({ delayMs: delay, streak: this.failureStreak, message: error && error.message });
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopped || this._disabled()) return;
      this.start().catch((error) => {
        // A PRE-READY failure during a restart attempt (e.g. the crashed instance's
        // socket still in TIME_WAIT -> EADDRINUSE) settles via fail() and never reaches
        // the post-ready exit handler -- so it re-schedules NOTHING on its own. Without
        // this continuation, one transient conflict would permanently end supervision.
        // Only restart-path failures chain here; the INITIAL daemon-boot start() stays
        // one-shot by design (a config-level port conflict does not heal by retrying).
        if (!this.stopped) this._scheduleRestart(error);
      });
    }, delay);
    this.restartTimer.unref?.();
  }

  // Called from the daemon's SIGTERM/SIGINT handler
  // synchronously, before its first await: after it returns this client can
  // never fork, schedule a restart or arm a timer again, so a gateway child
  // killed by systemd's cgroup sweep is not mistaken for a crash and never
  // respawned into a unit that is already stopping (repeated stop-sigterm
  // timeouts during shutdown, SIGNAL-FREE by design (never child.send/kill) and
  // idempotent: with survive ON the gateway outlives the daemon on purpose, and
  // with survive OFF the worker self-kills when its IPC channel drops.
  detachForShutdown() {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this._clearHealthyTimer();
    this._clearAdoptedWatch();
    return { pid: this.state.pid || null, adopted: !!this._adopted };
  }

  async stop() {
    this.stopped = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this._clearHealthyTimer();
    this._clearAdoptedWatch();

    // An adopted process has no `this.child` handle at all — stop
    // it the same way the mismatch-teardown path does (admin shutdown,
    // then poll for the port to close), falling back to a direct signal to
    // the known pid if the admin call itself is unreachable/unauthorized.
    if (this._adopted) {
      const port = this.state.port;
      const pid = this.state.pid;
      const token = S.readAdminToken(this._adminTokenFileFor(port));
      let shutdownAccepted = false;
      if (token && port) {
        const result = await S.postAdmin(port, '/_admin/shutdown', token, this.adminShutdownTimeoutMs);
        shutdownAccepted = !!(result && result.status === 200);
      }
      if (shutdownAccepted && port) {
        await this._waitPortClosed(port, this.portClosePollMs);
      } else if (pid) {
        try { process.kill(pid, 'SIGTERM'); } catch { /* expected: pid may already be gone, or belongs to a process we lack permission to signal — nothing more to do here */ }
      }
      this._adopted = false;
      this.child = null;
      this.state = { ...this.state, running: false, pid: null, adopted: false };
      return;
    }

    const child = this.child;
    if (!child) return;
    await new Promise((resolve) => {
      const done = () => resolve();
      child.once('exit', done);
      try {
        child.send?.({ type: 'shutdown' });
      } catch {
        // HANDLE: IPC send failed (e.g. channel already closed) — fall back
        // to a direct signal so stop() still converges on 'exit'.
        try { child.kill('SIGTERM'); } catch { /* expected: child may already be dead/unreachable — the forceTimer's SIGKILL below is the backstop */ }
      }
      const forceTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* expected: child already exited on its own before the force-kill deadline fired */ }
      }, 5000);
      forceTimer.unref?.();
    });
    this.child = null;
    this.state = { ...this.state, running: false, pid: null };
  }

  status() {
    return { ...this.state, port: this.state.port || S.resolvePort(this.env) };
  }

  // In-daemon-only reload trigger — sends {type:'reload'} to
  // the running child so it re-reads its config without a full restart. A
  // separate CLI process (bin/memda-mcp-gateway.js) cannot reach this
  // instance directly, which is fine: the child's own fs.watch (see
  // workers/mcp-gateway-process.js's installConfigWatcher) picks up a
  // CLI-driven config rewrite on its own within a couple of seconds. Returns
  // false (no-op) when there's no live/connected child to message.
  reload() {
    if (!this.child || !this.child.connected) return false;
    try {
      this.child.send({ type: 'reload' });
      return true;
    } catch {
      return false;
    }
  }

  async fetchStatus(options = {}) {
    const timeoutMs = Number(options.timeoutMs) || DEFAULT_STATUS_FETCH_TIMEOUT_MS;
    // Probe-and-adopt needs to check a CANDIDATE port before it
    // has committed to `this.state.port` — an explicit `options.port` wins
    // over the client's own remembered/env-default port.
    const port = options.port || this.state.port || S.resolvePort(this.env);
    return new Promise((resolve) => {
      const req = http.get(
        { host: '127.0.0.1', port, path: '/_status', timeout: timeoutMs },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            try {
              if (res.statusCode !== 200) return resolve(null);
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
              resolve(null);
            }
          });
        },
      );
      req.on('timeout', () => { req.destroy(); resolve(null); });
      req.on('error', () => resolve(null));
    });
  }
};

S.shared = null;

S.__module.exports = {
  McpGatewayClient: S.McpGatewayClient,
  getMcpGatewayClient: getMcp.getMcpGatewayClient,
  isGatewayDisabled: S.isGatewayDisabled,
  resolvePort: S.resolvePort,
  extractStderrExcerpt: S.extractStderrExcerpt,
  isSurviveEnabled: S.isSurviveEnabled,
  defaultAdminTokenFile: S.defaultAdminTokenFile,
};