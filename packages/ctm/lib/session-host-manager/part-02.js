// @a4-section session-host-manager/part-02 -- moved verbatim from ../session-host-manager.js (V lines 63-1406) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
const __dirname = srv.$dirname;
let ADOPT_DIAL_TIMEOUT_MS, EMPTY_TRIM_MIRRORS_RESULT, EventEmitter, HOST_HANDOFF_EXIT_CODE,
  HOST_LINGER_EXPIRED_EXIT_CODE, HeadlessTerminalRouter, HostedPtyAdapter, POOL_EMPTY_EXIT_CODE,
  POOL_RPC_LATE_TOMBSTONE_CAP, TERMINATE_ACK_TIMEOUT_MS, _dialControlSocketWithRetry, _openHostLogFd, _sleep,
  _stampMainArrival, _startScopeMove, _writeFrame, applyModelHostReceipt, createOverdueEdgeTrigger, crypto,
  dialHostState, dispatchOwnedInputAck, endpointFromRecord, fork, forkExecArgv, handoffOrchestrator,
  hashClosureFiles, hostDiagnosticFrame, hostIdForSession, isHostedAdapterLive, isHostedHeadlessLive,
  isHostedSessionStateAdoptable, isProcessAlive, listHostRecords, notePostRefusal, path, postIpcFrameObserved,
  postSelectedSocket, primeHostPgid, probeHostAliveDetailed, recordHostCrash, redialAdoptedHost,
  removeHostRecord, resolveHostSocketPath, resolveRealNode, sanitizeSessionOps, shutdownHostSession,
  stampHostRecordOwnership, survivorOptions, writeHostRecord;
srv.$mirrors({
  ADOPT_DIAL_TIMEOUT_MS: (v) => { ADOPT_DIAL_TIMEOUT_MS = v; },
  EMPTY_TRIM_MIRRORS_RESULT: (v) => { EMPTY_TRIM_MIRRORS_RESULT = v; },
  EventEmitter: (v) => { EventEmitter = v; }, HOST_HANDOFF_EXIT_CODE: (v) => { HOST_HANDOFF_EXIT_CODE = v; },
  HOST_LINGER_EXPIRED_EXIT_CODE: (v) => { HOST_LINGER_EXPIRED_EXIT_CODE = v; },
  HeadlessTerminalRouter: (v) => { HeadlessTerminalRouter = v; },
  HostedPtyAdapter: (v) => { HostedPtyAdapter = v; },
  POOL_EMPTY_EXIT_CODE: (v) => { POOL_EMPTY_EXIT_CODE = v; },
  POOL_RPC_LATE_TOMBSTONE_CAP: (v) => { POOL_RPC_LATE_TOMBSTONE_CAP = v; },
  TERMINATE_ACK_TIMEOUT_MS: (v) => { TERMINATE_ACK_TIMEOUT_MS = v; },
  _dialControlSocketWithRetry: (v) => { _dialControlSocketWithRetry = v; },
  _openHostLogFd: (v) => { _openHostLogFd = v; }, _sleep: (v) => { _sleep = v; },
  _stampMainArrival: (v) => { _stampMainArrival = v; }, _startScopeMove: (v) => { _startScopeMove = v; },
  _writeFrame: (v) => { _writeFrame = v; }, applyModelHostReceipt: (v) => { applyModelHostReceipt = v; },
  createOverdueEdgeTrigger: (v) => { createOverdueEdgeTrigger = v; }, crypto: (v) => { crypto = v; },
  dialHostState: (v) => { dialHostState = v; }, dispatchOwnedInputAck: (v) => { dispatchOwnedInputAck = v; },
  endpointFromRecord: (v) => { endpointFromRecord = v; }, fork: (v) => { fork = v; },
  forkExecArgv: (v) => { forkExecArgv = v; }, handoffOrchestrator: (v) => { handoffOrchestrator = v; },
  hashClosureFiles: (v) => { hashClosureFiles = v; }, hostDiagnosticFrame: (v) => { hostDiagnosticFrame = v; },
  hostIdForSession: (v) => { hostIdForSession = v; }, isHostedAdapterLive: (v) => { isHostedAdapterLive = v; },
  isHostedHeadlessLive: (v) => { isHostedHeadlessLive = v; },
  isHostedSessionStateAdoptable: (v) => { isHostedSessionStateAdoptable = v; },
  isProcessAlive: (v) => { isProcessAlive = v; }, listHostRecords: (v) => { listHostRecords = v; },
  notePostRefusal: (v) => { notePostRefusal = v; }, path: (v) => { path = v; },
  postIpcFrameObserved: (v) => { postIpcFrameObserved = v; },
  postSelectedSocket: (v) => { postSelectedSocket = v; }, primeHostPgid: (v) => { primeHostPgid = v; },
  probeHostAliveDetailed: (v) => { probeHostAliveDetailed = v; },
  recordHostCrash: (v) => { recordHostCrash = v; }, redialAdoptedHost: (v) => { redialAdoptedHost = v; },
  removeHostRecord: (v) => { removeHostRecord = v; },
  resolveHostSocketPath: (v) => { resolveHostSocketPath = v; },
  resolveRealNode: (v) => { resolveRealNode = v; }, sanitizeSessionOps: (v) => { sanitizeSessionOps = v; },
  shutdownHostSession: (v) => { shutdownHostSession = v; },
  stampHostRecordOwnership: (v) => { stampHostRecordOwnership = v; },
  survivorOptions: (v) => { survivorOptions = v; }, writeHostRecord: (v) => { writeHostRecord = v; },
});
// @a4-prelude-end

// The watchdog op-stamp tracker for the host
// frame stream, plus the `host:frame:<type>` wrapper both of this manager's frame seams share. The
// tracker resolves to the process singleton (`./perf-tracker-singleton` — the same instance
// server/init/01.js assigns to `S._perfTracker`), so the shared op-stamp buffer the watchdog worker
// reads is the one this manager writes; a manager built with `perfTracker: null` (or one whose
// require fails) simply never stamps. Frame handlers run synchronously here, so `runSyncProbed` holds
// the stamp for exactly the part that blocks the loop. The wrapper is module-level (not a method)
// because the unit test drives `_routeAdoptedFrame` on a minimal fake `this` that carries no manager
// methods.
let perfTrackerSingleton, _withHostFrameOp; srv.$step(() => { ({ perfTrackerSingleton, withHostFrameOp: _withHostFrameOp } = require('./perf-tracker-singleton')); }, 'const');

let SessionHostManager; srv.$step(() => { (SessionHostManager = class SessionHostManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.workerPath = options.workerPath || path.resolve(__dirname, '..', 'workers', 'session-host-process.js');
    this.poolPath = options.poolPath || path.resolve(__dirname, '..', 'workers', 'session-host-pool-process.js');
    this.usePool = options.usePool === true;
    this.logger = options.logger || console; this.isRecoveryProtectedHost = options.isRecoveryProtectedHost;
    // The platform the host spawn options and the stop path resolve for. Defaults to
    // process.platform, so every existing caller is unchanged; a test drives win32 from Linux.
    this._platform = options.platform || process.platform;
    // How the manager stops a host
    // process it has just declared dead. Injected exactly like
    // isRecoveryProtectedHost above -- this lib never learns how to kill a host
    // (server.js owns that), it just asks. Null when the caller supplies none.
    this.retireDeadHost = typeof options.retireDeadHost === 'function' ? options.retireDeadHost : null;
    // The watchdog op-stamp tracker for host frames — the process singleton unless a caller
    // (server/init/05.js) injects `perfTracker`, or disables stamping with a falsy one.
    this._perfTracker = options.perfTracker === undefined ? perfTrackerSingleton() : options.perfTracker;
    this._adoptDialTimeoutMs = Number(options.adoptDialTimeoutMs) > 0 ? Number(options.adoptDialTimeoutMs) : ADOPT_DIAL_TIMEOUT_MS; // test seam
    // Registry/socket wiring is entirely
    // conditional on the caller supplying a dataDir -- this lib never reads
    // env or resolves a data dir itself (server.js's own data dir, threaded
    // through options, is the only source). Tests that construct a manager
    // without dataDir get exactly today's behavior (no registry, no socket).
    this.dataDir = options.dataDir || '';
    this._serverBootId = options.serverBootId || crypto.randomUUID();
    // hostId -> { reason, upgrade, hostClosureHash, diskClosureHash } per adopted host (restart/resume).
    this.hostCompatibility = new Map();
    // hostId -> { closureHash, closureFiles } the live host LOADED (truthful preflight): adopted hosts
    // from their `state` frame; own-spawned hosts from `ready` (hash) + one PROBE `state` (file list).
    this.hostClosures = new Map();
    this._preDialed = new Map(); this._hostConns = new Map(); this._shutdownSessionWaiters = new Map(); // parked dials | conns of unadoptable-only hosts | ack waiters
    // The scrollback-snapshot-store-compatible dir threaded to host children
    // as CTM_HOST_SNAPSHOT_DIR (see _openHostLogFd's sibling threading below and
    // both fork sites). server.js passes the REAL store's own resolved dir
    // (honors CTM_SCROLLBACK_DIR overrides); this falls back to the same
    // dataDir-relative default the store itself uses when no override is set, so
    // a caller that only supplies dataDir (every existing test) still gets a
    // sensible, if unverified-against-the-store, default.
    this.scrollbackDir = options.scrollbackDir || (this.dataDir ? path.join(this.dataDir, 'scrollback') : '');
    // Host-lifecycle diagnostics the manager itself observes (crash-cap
    // trips, lingers) but has no DB/session-diagnostics access to record -- server.js
    // threads a callback through instead of this lib ever requiring a db/server
    // module. Never throws into a hot exit-handling path; always optional.
    this._onDiagnostic = typeof options.onDiagnostic === 'function' ? options.onDiagnostic : null;
    // HostIds this manager itself is about to
    // deliberately kill (e.g. server.js's boot-reconcile orphan sweep, right before
    // it sends a real shutdown to a foreign host) -- consulted by the pool exit
    // handler as an EXTRA exclusion from crash-cap recording, same shape as the
    // existing wasEmptyExit/wasLingerExpiry exclusions. In production this hostId
    // should never actually equal `this._poolHostId` (the ownsHostId() check keeps
    // the orphan sweep from ever targeting a host this manager owns), so this is a
    // belt-and-suspenders exclusion, not the primary fix.
    this._expectedExitHostIds = new Set();
    this._poolHostId = '';
    this._poolSocketPath = '';
    this._poolEndpoint = null;
    this._poolForkSeq = 0;
    // Pool-wide control-flip state, same shape as
    // HostedPtyAdapter._transport/_socketConn (see _startDedicated).
    this._poolTransport = 'ipc';
    this._poolSocketConn = null;
    this.hosts = new Map();
    this._adoptedHostRedials = new Map(); // lib/adopted-host-redial.js redial state by hostId
    this._adoptedHostRedialAttempts = new Map(); this._terminatingAdoptedRedials = false;
    this._poolLineage = new Set();
    this._poolLineageTimers = new Map();
    this._poolChild = null;
    this._poolClosed = true;
    // Set when the pool announces (or exits with the designated code
    // for) a deliberate empty-pool exit, so its exit handler stays quiet --
    // _ensurePool()'s existing "respawn if not connected" check already
    // re-forks on the next session create, so a designated exit needs no
    // additional respawn wiring, only a way to tell it apart from a crash.
    this._poolEmptyExit = false;
    // One waiter map + seq per RPC type, keyed by requestId, driven by the shared
    // _poolRequest helper below. Replaces the former paired _mirrorsReportWaiters /
    // _trimMirrorsWaiters (still one map per type -- requestIds are already namespaced by
    // type prefix, so this is the "per-type maps" option left as our call).
    this._poolRpcWaiters = { 'mirrors-report': new Map(), 'trim-mirrors': new Map() };
    this._poolRpcSeq = { 'mirrors-report': 0, 'trim-mirrors': 0 };
    // requestId -> true tombstones for timed-out requests, so a late arrival
    // is counted instead of silently dropped. Capped/evicted in FIFO order (see
    // POOL_RPC_LATE_TOMBSTONE_CAP) so a wedged pool can't leak these forever.
    this._poolRpcTombstones = { 'mirrors-report': new Map(), 'trim-mirrors': new Map() };
    this.poolRpcLateResults = { 'mirrors-report': 0, 'trim-mirrors': 0 };
    // Single-flight in-flight trim-mirrors promise. Only trim-mirrors
    // coalesces -- mirrors-report stays one-request-per-caller (design explicitly excludes it).
    this._trimMirrorsInFlight = null;
 // latest
    // host-threadpool frame per hostId (pool hostId or a dedicated host's sessionId),
    // keyed so a caller (server.js) can read the pool's own reading for golden signals
    // + /api/diagnostics/session-resources without this lib ever touching a DB. Report-
    // only, same seam shape as _onDiagnostic -- never a path that kills/respawns/migrates
    // anything on 'stalled' (see _handleThreadpoolFrame below and its test).
    this._threadpoolStates = new Map();
 // hostId -> the last
    // instant ANY frame arrived from that host. This is the readiness ledger's
    // ONE liveness input (server.js injects `lastFrameAt` into it): a hard
    // serialize miss on a host whose lastFrameAt is newer than the request was
    // issued is 'degraded' (readiness), never a kill. Written by
    // _handleChildMessage and _handleThreadpoolFrame below on
    // every received frame; dropped when the manager announces 'host-exit'.
    this._hostFrameAt = new Map();
 // the ONE place a host's
    // frame clock is dropped. Every death path announces itself as
    // 'host-exit {hostId, kind}' -- pool, adopted (lib/adopted-host-redial.js) and
    // dedicated (HostedPtyAdapter's child 'exit' handler below) -- so a future death
    // path is covered by emitting that event alone, and no call site can forget the
    // clock (the earlier inline delete at the pool exit left the adopted and
    // dedicated paths leaking it).
    this.on('host-exit', ({ hostId } = {}) => { if (hostId) this._hostFrameAt.delete(String(hostId)); });
    this._onThreadpoolReport = typeof options.onThreadpoolReport === 'function' ? options.onThreadpoolReport : null;
 // report-only seam for
    // input-ack frames -- server.js's _onHostInputAck. Same shape as onThreadpoolReport.
    this._onInputAck = typeof options.onInputAck === 'function' ? options.onInputAck : null; this._onSessionDiagnostic = typeof options.onSessionDiagnostic === 'function' ? options.onSessionDiagnostic : null; // probe: host-diagnostic rows
    // At most one report-only headless-op-overdue diagnostic per (hostId, sid8, seq).
    this._headlessOpOverdue = createOverdueEdgeTrigger();
  }

  createPty(options = {}) {
    const host = new HostedPtyAdapter({
      ...options,
      workerPath: this.workerPath,
      pooled: this.usePool,
      autoStart: false,
      manager: this,
      logger: this.logger,
      // The manager is authoritative for the op-stamp tracker, so `perfTracker: null` on the
      // manager opts its dedicated (self-forked) hosts out too.
      perfTracker: this._perfTracker,
    });
    this.hosts.set(options.sessionId, host);
    if (this.usePool) {
      this._poolLineage.add(options.sessionId);
      const timer = this._poolLineageTimers.get(options.sessionId);
      if (timer) clearTimeout(timer);
      this._poolLineageTimers.delete(options.sessionId);
    }
    host._start();
    if (this.usePool && this._poolHostId) this._refreshPoolHostRecordAsync();
    return host;
  }

  // Fire-and-forget registry write/remove --
  // must never block or throw into a PTY lifecycle path. Callers pass a
  // partial record; hostId/serverBootId/timestamps are filled in here so
  // every call site doesn't have to repeat that plumbing.
  _writeHostRecordAsync(partial) {
    if (!this.dataDir || !partial?.hostId) return;
    const now = Date.now();
    return this._trackRegistryOp(stampHostRecordOwnership(this.dataDir, partial, this._pidStartedAtCache ||= new Map()).then((owned) => writeHostRecord(this.dataDir, {
      ...owned, // The lib adds this manager's realpath dataDir + the pid's start time
      serverBootId: this._serverBootId,
      startedAt: partial.startedAt || now,
      updatedAt: now,
    })).catch((err) => {
      this.logger.warn?.(`[session-host-registry] write failed for ${partial.hostId}: ${err?.message || err}`);
    }));
  }

  _removeHostRecordAsync(hostId) {
    if (!this.dataDir || !hostId || this.isRecoveryProtectedHost?.(hostId)) return;
    return this._trackRegistryOp(removeHostRecord(this.dataDir, hostId).catch((err) => {
      this.logger.warn?.(`[session-host-registry] remove failed for ${hostId}: ${err?.message || err}`);
    }));
  }

  // Fire-and-forget append to the on-disk crash-death log, consulted
  // by the boot reconcile pass (server.js) BEFORE it decides to adopt anything --
  // never blocks/throws into the exit handler that calls this.
  _recordHostCrashAsync(at = Date.now()) {
    if (!this.dataDir) return;
    return this._trackRegistryOp(recordHostCrash(this.dataDir, at).catch((err) => {
      this.logger.warn?.(`[session-host-registry] crash-log write failed: ${err?.message || err}`);
    }));
  }
  _trackRegistryOp(promise) { if (!promise) return promise; const ops = (this._registryOps ||= new Set()); ops.add(promise); promise.finally(() => ops.delete(promise)); return promise; }
  async _drainRegistryOps() { while (this._registryOps?.size) await Promise.allSettled([...this._registryOps]); }

  // The manager's one seam for reporting host-lifecycle diagnostics
  // it cannot itself persist (no DB access, by design -- see the constructor's
  // onDiagnostic comment). Swallows callback errors so a broken hook can never
  // crash a hot exit-handling path.
  _emitDiagnostic(event, details) {
    if (!this._onDiagnostic) return;
    try {
      this._onDiagnostic(event, details);
    } catch (err) {
      this.logger.warn?.(`[session-host-diagnostic] onDiagnostic hook threw for ${event}: ${err?.message || err}`);
    }
  }

  // The pool sessionIds is the live set of sessions currently routed to the
  // pooled host -- re-derive it from this.hosts rather than tracking a
  // separate counter, so it can never drift from the actual routing table.
  // `host._pooled` is true for BOTH a freshly
  // spawned AND an ADOPTED pooled adapter, but an adopted session's PTY lives in a FOREIGN pool
  // process. Without excluding `_adopted`, this manager's own pool record would list a session it
  // does not host, so the next boot's reconcile finds that sessionId under TWO records and dialing
  // this one always misses ('session-not-in-host-state'), falling through to an unnecessary revive.
  _refreshPoolHostRecordAsync() {
    if (!this._poolHostId) return;
    const sessionIds = [];
    for (const [sessionId, host] of this.hosts) {
      if (host._pooled && !host._adopted) sessionIds.push(sessionId);
    }
    return this._writeHostRecordAsync({
      hostId: this._poolHostId,
      kind: 'pool',
      pid: this._poolPid(),
      socketPath: this._poolSocketPath, endpoint: this._poolEndpoint,
      sessionIds, closureHash: this._poolClosureHash || '',
    });
  }

  // The code a live host LOADED, so restart preflight can predict a handoff before the next boot does.
  _recordHostClosure(hostId, closureHash, closureFiles) {
    if (!hostId) return;
    const prev = this.hostClosures.get(String(hostId));
    this.hostClosures.set(String(hostId), {
      closureHash: String(closureHash || prev?.closureHash || ''),
      closureFiles: Array.isArray(closureFiles) ? closureFiles.map(String) : (prev?.closureFiles || null),
    });
  }

  // `ready` carries only closureHash; the file list comes from one PROBE-role `state` reply (a probe
  // hello never takes control or resumes restored PTYs). Best-effort: unknown files => "not differing".
  _learnOwnHostClosure(hostId, record, closureHash) {
    if (!hostId) return;
    this._recordHostClosure(hostId, closureHash, null);
    if (!record || !record.socketPath) return;
    probeHostAliveDetailed(record, { includeState: true }).then((probed) => {
      const files = probed?.state?.closureFiles;
      if (Array.isArray(files) && this.hostClosures.has(String(hostId))) this._recordHostClosure(hostId, probed.state.closureHash, files);
    }, () => { /* expected: probeHostAliveDetailed never rejects; a missing file list only weakens preflight */ });
  }

  // True only when the host's loaded hash is known AND differs from the same file list hashed from disk now.
  hostCodeDiffersFromDisk(hostId) {
    const entry = this.hostClosures.get(String(hostId || ''));
    if (!entry || !entry.closureHash || !Array.isArray(entry.closureFiles) || !entry.closureFiles.length) return false;
    return hashClosureFiles(entry.closureFiles) !== entry.closureHash;
  }

  get(sessionId) {
    return this.hosts.get(sessionId);
  }

  has(sessionId) {
    return this.hosts.has(sessionId);
  }

  // has() answers "is there a ROUTE" and stays true for a retained corpse; this asks for liveness.
  hasLiveHost(sessionId) {
    return isHostedAdapterLive(this.hosts.get(String(sessionId || '')) || null);
  }
  hasLiveHeadless(sessionId) {
    return isHostedHeadlessLive(this.hosts.get(String(sessionId || '')) || null);
  }
  markHeadlessReady(sessionId, ready = true) {
    const host = this.hosts.get(String(sessionId || ''));
    if (!host) return false;
    host._headlessReady = ready === true;
    return host._headlessReady;
  }
  // Bounded, content-free facts for lifecycle diagnostics. The logical session owns the
  // adapter reference while this manager owns the transport route; reporting both sides lets
  // operators distinguish a retained terminal exit from a stale/replaced handle without
  // exposing command lines, environment, cwd, or terminal content.
  lifecycleStatus(sessionId, expectedAdapter = null) {
    const host = this.hosts.get(String(sessionId || '')) || null;
    const adapter = expectedAdapter instanceof HostedPtyAdapter ? expectedAdapter : null;
    if (!host && !adapter) {
      return {
        routeOwned: false,
        adapterMatches: false,
        pooled: null,
        started: null,
        closed: null,
        ptyClosed: null,
        exitSeen: null,
        exitRetained: null,
        dataListenerCount: null,
        exitListenerCount: null,
        killBackstopPending: null,
        headlessReady: null,
      };
    }
    const observed = adapter || host;
    return {
      routeOwned: !!host,
      adapterMatches: !!host && host === adapter,
      pooled: observed._pooled === true,
      started: observed.started === true,
      closed: observed.closed === true,
      ptyClosed: observed.ptyClosed === true,
      exitSeen: observed._sawPtyExit === true,
      exitRetained: !!observed._exitEvent,
      dataListenerCount: observed._events.listenerCount('data'),
      exitListenerCount: observed._events.listenerCount('exit'),
      killBackstopPending: !!observed._killExitTimer,
      headlessReady: observed._headlessReady !== false,
    };
  }

  ownsLineage(sessionId) {
    return this.hosts.has(sessionId) || this._poolLineage.has(sessionId);
  }

  postHeadlessMessage(message) {
    const host = this.get(message && message.sessionId);
    if (!host) return false;
    return host.postHeadlessMessage(message) === true;
  }

  // Same fix as HostedPtyAdapter.terminate() -- wait (bounded) for the pool's
  // own shutdown-all-ack before forcing SIGTERM on it, instead of always racing the
  // two. Per-host terminate() calls run in parallel (each already bounds itself to
  // TERMINATE_ACK_TIMEOUT_MS) so this doesn't turn into a serial N * 1500ms wait.
  // { intent } -- 'restart' threads to every per-host terminate() AND the pool-wide
  // 'shutdown-all', awaits the same acks, and skips the SIGTERMs. Restart/resume rule: only
  // per-session actions (tab close, park, user stop) and the explicit orphan/crash-cap shutdowns
  // send intent:'user'; every process-exit path (restart AND SIGTERM shutdown) sends 'restart'.
  async terminateAll({ intent = 'user' } = {}) {
    // Settle in-flight registry writes (tracked by _trackRegistryOp) FIRST, and keep this the ONLY await before the synchronous this.hosts.clear() below -- that sync clear is what neutralises every adopted host's async close path (see the block below).
    await this._drainRegistryOps();
    this._terminatingAdoptedRedials = true; // Prevents host.terminate() below from re-arming a redial
    for (const p of this._adoptedHostRedials.values()) p.catch(() => { /* expected: abandoned during teardown */ });
    this._adoptedHostRedials.clear(); this._adoptedHostRedialAttempts.clear();
    const hostList = [...this.hosts.values()];
    const hostTerminations = hostList.map((host) => Promise.resolve(host.terminate({ intent }))
      .catch(() => {
        /* expected: one wedged/errored host must not block tearing down the rest */
      }));
    // Two related gaps in tearing
    // down an ADOPTED host (pooled or dedicated) through terminateAll(), both
    // found by tests/restart-survival-e2e.test.js's clean-stop leg:
    //
    // (1) An adopted POOLED host has no shared this._poolChild on THIS manager
    //     (adoptHost deliberately never assigns one -- an adopted
    //     pool is a FOREIGN process this manager never forked). The
    //     this._poolChild-based kill further down therefore never reaches it,
    //     and a pooled adapter's own terminate() deliberately skips killing its
    //     shared child on a per-session call (closing one tab must never blast
    //     every other session still living on the same pool). Left as-is, a
    //     clean/user-intent shutdown would never actually kill an adopted
    //     pool's real process -- it would linger forever, reaped only by the
    //     NEXT boot's orphan sweep.
    //
    // (2) Registry-record removal for ANY adopted host (pooled or dedicated)
    //     is normally driven by that host's own control-socket 'close' event
    //     (adoptHost's `conn.on('close', ...)`), which only acts when
    //     `this.hosts.get(sessionId) === adapter` still holds. `this.hosts
    //     .clear()` a few lines below runs SYNCHRONOUSLY, well before that
    //     async close event can ever fire -- so the guard is always false by
    //     the time it does, and the record is silently never removed.
    //
    // Both are fixed here, once per distinct adopted hostId (never for a
    // manager-forked host, which already has its own correct path), gated on
    // non-restart intent -- a restart must still leave every adopted host (and
    // its registry record) alone for the next boot to adopt again.
    if (intent !== 'restart') {
      const handledAdoptedHostIds = new Set();
      for (const host of hostList) {
        if (!host._adopted || !host._hostId || handledAdoptedHostIds.has(host._hostId)) continue;
        handledAdoptedHostIds.add(host._hostId);
        if (host._pooled) {
          try { host._child?.kill('SIGTERM'); } catch { /* expected: already gone */ }
        }
        this._removeHostRecordAsync(host._hostId);
      }
    }
    this.hosts.clear();
    for (const timer of this._poolLineageTimers.values()) clearTimeout(timer);
    this._poolLineageTimers.clear();
    this._poolLineage.clear();
    if (this._poolChild && !this._poolClosed) {
      const ackPromise = new Promise((resolve) => { this.once('shutdown-all-ack', resolve); });
      // Explicit now -- today's real-kill behavior, unchanged.
      // Route through _postToPool so this respects the control flip like every
      // other pool send, instead of always hard-coding the IPC channel.
      this._postToPool({ type: 'shutdown-all', intent });
      await Promise.race([ackPromise, _sleep(TERMINATE_ACK_TIMEOUT_MS)]);
      if (intent !== 'restart') {
        try { this._poolChild.kill('SIGTERM'); } catch {}
      }
    }
    await Promise.all(hostTerminations);
    await this._drainRegistryOps(); // No registry write may outlive the teardown
    this._poolChild = null;
    this._poolClosed = true;
    this._poolTransport = 'ipc';
    try { this._poolSocketConn?.destroy(); } catch { /* expected: best-effort; a ref'd socket the surviving 'restart' pool child never closes */ } this._poolSocketConn = null;
    for (const waiters of Object.values(this._poolRpcWaiters)) {
      for (const waiter of waiters.values()) {
        clearTimeout(waiter.timer);
        waiter.resolve(waiter.emptyResult);
      }
      waiters.clear();
    }
    this._trimMirrorsInFlight = null;
  }

  _unregister(sessionId, host) {
    let routeClosed = false;
    if (this.hosts.get(sessionId) === host) {
      this.hosts.delete(sessionId);
      routeClosed = true;
    }
    if (this.usePool && this._poolLineage.has(sessionId)) {
      const prior = this._poolLineageTimers.get(sessionId);
      if (prior) clearTimeout(prior);
      const timer = setTimeout(() => {
        this._poolLineage.delete(sessionId);
        this._poolLineageTimers.delete(sessionId);
      }, 60_000);
      timer.unref?.();
      this._poolLineageTimers.set(sessionId, timer);
    }
    if (routeClosed) this.emit('host-route-closed', { sessionId, host });
    if (routeClosed && host?._pooled && this._poolHostId) this._refreshPoolHostRecordAsync();
  }

  async destroySession(sessionId, options = {}) {
    const id = String(sessionId || '');
    const host = id ? this.hosts.get(id) : null;
    if (!host) return { status: 'missing', sessionId: id };
    const timeoutMs = Math.max(1, Number(options.timeoutMs) || 5_000);
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.off('host-route-closed', onClosed);
        if (error) reject(error);
        else resolve({ status: 'closed', sessionId: id });
      };
      const onClosed = (event) => {
        if (event?.sessionId === id && event?.host === host) finish();
      };
      const timer = setTimeout(() => {
        const error = new Error(`session host close timed out for ${id.slice(0, 8)}`);
        error.code = 'SESSION_HOST_CLOSE_TIMEOUT';
        finish(error);
      }, timeoutMs);
      timer.unref?.();
      this.on('host-route-closed', onClosed);
      if (host._pooled) {
        if (!host.postHeadlessMessage({ type: 'destroy', sessionId: id })) {
          const error = new Error(`session host close request failed for ${id.slice(0, 8)}`);
          error.code = 'SESSION_HOST_CLOSE_UNAVAILABLE';
          finish(error);
        }
      } else {
        host.terminate();
      }
    });
  }

  _emitHeadlessMessage(message) {
    this.emit('headless-message', message);
  }

  _emitHostError(sessionId, err) {
    this.emit('host-error', { sessionId, error: err });
  }

 // the ONE
  // place both call sites (the pool's frames via _handlePoolMessage, a dedicated host's
  // via HostedPtyAdapter._handleChildMessage) funnel a 'host-threadpool' frame through.
  // Logs exactly one `[session-host-pool] threadpool-<state>` line per state TRANSITION
  // (never a per-tick echo -- the monitor itself already only frames on transition or once
  // per its own report interval, but this dedupes defensively against redelivery), and
  // forwards every frame to the optional onThreadpoolReport hook (server.js's __host__
  // diagnostic-row writer + golden-signals feed) -- report-only, exactly like _onDiagnostic; nothing
  // here kills/respawns/migrates a host. The SUPERVISOR only supersedes that: server.js's onThreadpoolReport -> hostHealth.recordThreadpool -> evacuateStalledHost evacuates a stalled host.
  _handleThreadpoolFrame(hostId, msg) {
    if (!msg || typeof msg !== 'object') return;
    // A threadpool report is a frame like any other -- the host's
    // main thread is alive and talking even when its threadpool is wedged (the
    // shape: the threadpool stalls while PTY I/O keeps flowing).
    this._noteHostFrame(hostId);
    const state = msg.state === 'stalled' ? 'stalled' : 'ok';
    const prev = this._threadpoolStates.get(hostId);
    // The frame's per-session view, sanitized to strings/numbers and capped at 5.
    const sessionOps = sanitizeSessionOps(msg.sessionOps, 5);
    const snapshot = {
      hostId,
      pid: Number.isFinite(msg.pid) ? msg.pid : (prev?.pid ?? null),
      state,
      pendingRequests: Number(msg.pendingRequests) || 0,
      oldestPendingMs: Number(msg.oldestPendingMs) || 0,
      requestsPerMin: Number(msg.requestsPerMin) || 0,
      byType: msg.byType && typeof msg.byType === 'object' ? { ...msg.byType } : {},
      probeMs: Number.isFinite(msg.probeMs) ? msg.probeMs : null,
      sessionOps,
      receivedAt: Date.now(),
    };
    this._threadpoolStates.set(hostId, snapshot);
    if (!prev || prev.state !== state) {
      this.logger.warn?.(`[session-host-pool] threadpool-${state} hostId=${hostId} pid=${snapshot.pid} pendingRequests=${snapshot.pendingRequests} oldestPendingMs=${snapshot.oldestPendingMs}`);
    }
    // One report-only diagnostic per (hostId, sid8, seq) at >= 30 s. Never
    // rejects/times out/reorders an op, and never touches host or session state.
    for (const hit of this._headlessOpOverdue.next(sessionOps, hostId, (sid8) => {
      for (const sid of this.hosts.keys()) if (sid.startsWith(sid8)) return sid;
      return sid8;
    })) {
      try { this._onSessionDiagnostic?.(hit.sessionId, 'headless-op-overdue', hit.details); }
      catch (err) { this.logger.warn?.(`[session-host-pool] onSessionDiagnostic hook threw: ${err?.message || err}`); }
    }
    if (this._onThreadpoolReport) {
      try { this._onThreadpoolReport(snapshot); }
      catch (err) { this.logger.warn?.(`[session-host-pool] onThreadpoolReport hook threw: ${err?.message || err}`); }
    }
  }

 // the ONE place both
  // transports' input-ack frame funnels through -- mirrors _handleThreadpoolFrame's
  // shape. Report-only: forwards to the optional onInputAck hook (server.js's
  // _onHostInputAck) with the sessionId attached; never mutates host/session state itself.
  _handleInputAckFrame(sessionId, msg, origin) {
    return dispatchOwnedInputAck(this, sessionId, msg, origin);
  }

  // Public read for callers (server.js's /api/diagnostics/session-resources) that want the
  // pool's own latest reading without reaching into this manager's private state.
  getPoolThreadpoolSnapshot() {
    if (!this._poolHostId) return null;
    return this._threadpoolStates.get(this._poolHostId) || null;
  }

  isPooled() {
    return this.usePool === true;
  }

  // belt-and-suspenders check for server.js's boot-reconcile orphan sweep -- a
  // hostId this manager itself owns (its OWN forked pool, or any currently-routed
  // adapter that it spawned itself rather than adopted) must NEVER be treated as a
  // sweepable orphan, even if its on-disk registry record momentarily has an empty
  // `sessionIds` (e.g. a freshly-prewarmed pool writes its 'ready' record before any
  // session has been routed to it yet -- trivially "no intersection with startup
  // tasks", but very much NOT dead). The primary guard is comparing
  // record.serverBootId against this boot's own _serverBootId (server.js); this is
  // the second, independent check -- true for the manager's own live pool AND any
  // dedicated host this manager forked itself (excludes ADOPTED adapters
  // deliberately: an adopted host is, by definition, a foreign process the boot
  // reconcile is specifically allowed to have opinions about).
  ownsHostId(hostId) {
    const id = String(hostId || '');
    if (!id) return false;
    if (id === this._poolHostId) return true;
    for (const host of this.hosts.values()) {
      if (!host._adopted && host._hostId === id) return true;
    }
    return false;
  }

  // The lookup itself lives in
  // lib/own-pool-handoff.js -- this file is frozen at its size ceiling. Behaviour is unchanged:
  // a dedicated host (hostId == sessionId), a session on this manager's own live pool
  // (this._poolHostId) and an ADOPTED session (host._hostId) all answer exactly as before.
  hostIdForSession(sessionId) { return hostIdForSession(this, sessionId); }

 // the per-host frame clock.
  // `_noteHostFrame` is called for every frame a host sends (see
  // _handleChildMessage and _handleThreadpoolFrame); `lastFrameAt`
  // is the public read server.js injects into lib/host-health-ledger.js. One
  // per frame -- no allocation beyond that, no event emitted per frame.
  _noteHostFrame(hostId) {
    const id = String(hostId || '');
    if (!id) return;
    this._hostFrameAt.set(id, Date.now());
  }

  lastFrameAt(hostId) {
    const id = String(hostId || '');
    if (!id) return 0;
    return this._hostFrameAt.get(id) || 0;
  }

  // Reconstructs the same shape of record `_shutdownOrphanHost` (server.js)
  // expects -- {hostId, kind, pid, socketPath, sessionIds} -- from this manager's
  // own live routing state, so the revive path never has to block on an async
  // registry read. sessionIds lets the caller fan a per-session diagnostic out
  // to every session the host was serving. Returns null when this manager has
  // no host currently answering to hostId (e.g. it already exited, or the id
  // was never ours).
  hostRecordForId(hostId) {
    const id = String(hostId || '');
    if (!id) return null;
    if (id === this._poolHostId) {
      const sessionIds = [];
      for (const [sessionId, host] of this.hosts) {
        if (host._hostId === id || (!host._hostId && host._pooled)) sessionIds.push(sessionId); // own-pool: no _hostId
      }
      return { hostId: id, kind: 'pool', pid: this._poolPid(), socketPath: this._poolSocketPath, sessionIds };
    }
    let matched = null;
    const sessionIds = [];
    for (const [sessionId, host] of this.hosts) {
      if (host._hostId !== id) continue;
      sessionIds.push(sessionId);
      if (!matched) matched = host;
    }
    if (!matched) return null;
    return {
      hostId: id, kind: matched._pooled ? 'pool' : 'dedicated', pid: matched.hostPid, socketPath: matched._socketPath, sessionIds,
    };
  }

  // Register a hostId this manager is about to deliberately kill
  // (e.g. server.js's boot-reconcile orphan sweep) as an expected exit -- if that
  // exit lands on the manager's OWN pool child (it should never legitimately do
  // so, but this is the belt-and-suspenders half), the exit handler treats
  // it exactly like the existing wasEmptyExit/wasLingerExpiry exclusions: logged,
  // never crash-recorded. Self-expiring (30s) so a mark that never gets consumed
  // (the swept host was foreign, as expected) can't leak forever.
  expectHostExit(hostId) {
    const id = String(hostId || '');
    if (!id) return;
    this._expectedExitHostIds.add(id);
    const timer = setTimeout(() => this._expectedExitHostIds.delete(id), 30_000);
    timer.unref?.();
  }

  // Short, filename-safe slug derived from this manager's
  // (== this server boot's) serverBootId, so control-socket filenames can't
  // collide with a still-alive host left over from a previous boot.
  _bootSlug() {
    return String(this._serverBootId || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || 'noboot';
  }

  // Reattach to a still-alive host from a PREVIOUS boot: ONE call per host record, reusing the
  // connection dialHostState parked (else dials), resolving at the 'state' reply. Resolves
  // { adapters: Map<sessionId,{adapter}>, adoptedSessionIds, unadoptableSessionIds, compatibility };
  // sessions without a current-format headless mirror are unadoptable (retire them with
  // shutdownSession), never a pool kill. Rejects on dial/protocol failure (caller defers/revives).
  async adoptHost({ record, timeoutMs = this._adoptDialTimeoutMs, preDialed, reuse } = {}) {
    const hostId = String(record?.hostId || '');
    // The endpoint comes from the record (endpointFromRecord), so a POSIX record written
    // before this change -- socketPath, no endpoint -- dials exactly as it did.
    const endpoint = endpointFromRecord(record);
    const socketPath = String(endpoint?.address || '');
    if (!hostId || !socketPath) {
      throw Object.assign(new Error('adoptHost requires record.hostId and record.socketPath'), { code: 'ADOPT_RECORD_INVALID' });
    }
    const pooled = record.kind === 'pool';
    let pre = preDialed || this._preDialed.get(hostId) || null;
    this._preDialed.delete(hostId);
    if (pre && (!pre.conn || pre.conn.destroyed)) pre = null;
    let stateSessions = pre ? (pre.state.sessions || []) : null;
    let compatibility = pre ? pre.decision : null;
    let loadedState = pre ? pre.state : null;
    // Own per-hostId dispatch (_routeAdoptedFrame): a foreign pool must not touch our pool flags.
    let conn = pre ? pre.conn : null;
    if (!conn) conn = await _dialControlSocketWithRetry(endpoint, {
      serverBootId: this._serverBootId,
      timeoutMs,
      onState: (msg, decision) => { stateSessions = Array.isArray(msg?.sessions) ? msg.sessions : []; compatibility = decision; loadedState = msg; },
      onFrame: (msg) => { this._routeAdoptedFrame(hostId, msg, conn); },
    });
    if (!Array.isArray(stateSessions)) {
      try { conn.destroy(); } catch { /* expected: already gone */ }
      throw Object.assign(new Error('adoptHost: host replied without a usable state'), { code: 'ADOPT_NO_STATE' });
    }
    const unadoptableSessionIds = stateSessions
      .filter((entry) => entry && entry.sessionId && entry.phase === 'running' && !isHostedSessionStateAdoptable(entry))
      .map((entry) => String(entry.sessionId));
    if (unadoptableSessionIds.length) {
      this._hostConns.set(hostId, conn);
      conn.once('close', () => { if (this._hostConns.get(hostId) === conn) this._hostConns.delete(hostId); });
    }

    const adapters = new Map();
    const adoptedSessionIds = [];
    for (const entry of stateSessions) {
      if (!entry || !entry.sessionId || entry.phase !== 'running' || unadoptableSessionIds.includes(String(entry.sessionId))) continue;
      const sessionId = String(entry.sessionId);
      const adapter = reuse?.get(sessionId) || new HostedPtyAdapter({ // reuse: a handoff keeps each adapter's identity
        sessionId,
        manager: this,
        logger: this.logger,
        pooled,
        autoStart: false,
        cols: Number(entry.cols) || 120,
        rows: Number(entry.rows) || 30,
        headlessReady: entry.headlessReady === true,
        perfTracker: this._perfTracker, // See createPty — the manager decides
      });
      adapter._hostId = hostId;
      // Explicit marker distinguishing an
      // ADOPTED adapter from a freshly-spawned one -- `_hostId` alone doesn't
      // do it (a freshly-spawned DEDICATED adapter also gets `_hostId =
      // this.sessionId`). terminateAll() uses this to fix up registry-record
      // cleanup that the per-adapter close/exit handler's `this.hosts.get(...)
      // === adapter` guard can no longer do once terminateAll() clears
      // `this.hosts` synchronously ahead of that async event.
      adapter._adopted = true;
      adapter._socketPath = socketPath;
      adapter.pid = Number(entry.pid) || 0;
      adapter.hostPid = Number(record.pid) || 0;
      adapter.started = true;
      applyModelHostReceipt(adapter, entry);
      // An adopted host -- pooled
      // or dedicated -- is a FOREIGN process this manager never forked. It gets its
      // OWN routing entry, dedicated-adapter-style, instead of seizing manager-global
      // state: `_transport`/`_socketConn` point at THIS adapter's own dial, and (for a
      // pooled adapter specifically) `_post` is overridden per-INSTANCE so it writes
      // directly to that same connection instead of the prototype's pooled branch,
      // which unconditionally routes through `this._manager._postToPool()` -- i.e. the
      // MANAGER's OWN pool slot (see HostedPtyAdapter._post's `if (this._pooled) return
      // this._manager._postToPool(...)` branch, unchanged and untouched by this fix).
      // Every other pooled-vs-dedicated behavior (kill()'s timeout-vs-SIGKILL-backstop
      // branch, destroySession()'s postHeadlessMessage-vs-terminate() branch,
      // terminateAll()'s per-host restart-intent skip) still keys off `_pooled`
      // unchanged -- only the wire write is redirected.
      adapter._transport = 'socket';
      adapter._socketConn = conn;
      // Synthetic "child" handle (no real ChildProcess): kill()'s dedicated SIGKILL backstop reads
      // this._child, so a wedged adopted dedicated host keeps a kill escape hatch. The pooled
      // kill() path never reads it (a per-session kill must not blast the pool); harmless to set.
      // A raw pid kill would end this host and its sessions with no chance to
      // stop cleanly, and no signal reaches another process there. Only a dedicated host reaches this
      // kill, so the stop is that host's own `shutdown` control request (a dedicated host has no
      // `shutdown-all` case), sent over the control connection this manager already holds
      // for it (the per-instance `_post` installed just below). A host whose endpoint is already gone
      // is already stopping, which still counts as a delivered stop. POSIX: today's process.kill.
      adapter._child = {
        pid: adapter.hostPid,
        connected: false,
        killed: false,
        kill: (signal) => {
          if (this._platform === 'win32') {
            adapter._post({ type: 'shutdown', intent: 'user' });
            return true;
          }
          try { process.kill(adapter.hostPid, signal || 'SIGTERM'); return true; } catch { return false; }
        },
      };
      // Per-instance override, both pooled and dedicated (note:
      // dedicated's synthetic `_child` is always disconnected, so the
      // prototype's IPC fallback can never fire) -- redial on write failure
      // (lib/adopted-host-redial.js) instead of failing forever.
      adapter._post = (message) => {
        if (adapter.closed) { notePostRefusal(message); return false; }
        // This per-instance override stays the selected route for an adopted host. The helper
        // owns the WHOLE second-lookup/write/error boundary, so a caught failure falls through to
        // this adapter's ORIGINAL redial (never lost, never doubled) and only a genuinely missing
        // socket refuses here.
        if (adapter._socketConn && !adapter._socketConn.destroyed) {
          if (postSelectedSocket(() => adapter._socketConn, message, (err) => adapter._events.emit('host-error', err))) return true;
          this._redialAdoptedHost(hostId, endpoint);
          return false;
        }
        notePostRefusal(message);
        this._redialAdoptedHost(hostId, endpoint);
        return false;
      };
      if (pooled) this._poolLineage.add(sessionId);
      this.hosts.set(sessionId, adapter);
      adoptedSessionIds.push(sessionId);
      adapters.set(sessionId, { adapter });
    }

    if (!adoptedSessionIds.length) {
      // Nothing left to adopt: don't take registry ownership of a host we route nothing through.
      if (!unadoptableSessionIds.length) { try { conn.destroy(); } catch { /* expected: already gone */ } }
      return { adapters, adoptedSessionIds, unadoptableSessionIds, compatibility };
    }

    // Redial first (exit only once exhausted). Destructure
    // `{ adapter }` -- the prior un-destructured comparison was always-true dead code.
    conn.on('close', () => {
      for (const [sessionId, { adapter }] of adapters) {
        if (adapter.closed || adapter._socketConn !== conn || this.hosts.get(sessionId) !== adapter) continue;
        this._redialAdoptedHost(hostId, endpoint);
        break;
      }
    });

    // Registry ownership transfer: this boot's serverBootId now owns the record.
    this._writeHostRecordAsync({
      hostId, kind: pooled ? 'pool' : 'dedicated', pid: Number(record.pid) || 0, socketPath,
      sessionIds: adoptedSessionIds, startedAt: record.startedAt, closureHash: compatibility?.hostClosureHash || '', predecessorHostId: record.predecessorHostId,
    });
    this.hostCompatibility.set(hostId, compatibility);
    this._recordHostClosure(hostId, loadedState?.closureHash, loadedState?.closureFiles);
 // an adopted host is a FOREIGN process this
    // manager never forked, and this ONE site covers boot adoption (server/parts/57-pid-command.js) and
    // handoff (lib/host-handoff-orchestrator.js) -- cache its pgid so the launchd/bare-shell survival
    // proof can read it synchronously from the restart guard. Never blocks adoption; a failure is REPORTED.
    primeHostPgid(Number(record.pid)).then((r) => {
      if (!r.ok) this.logger.warn?.(`[session-host-pgid] prime failed host=${hostId} pid=${record.pid}: ${r.reason}`);
    }).catch((err) => {
      this.logger.warn?.(`[session-host-pgid] prime failed host=${hostId} pid=${record.pid}: ${err?.message || err}`);
    });
    // Reverse hygiene --
    // best-effort, never blocks adoption. A sessionId must appear in AT MOST ONE
    // registry record. `_refreshPoolHostRecordAsync`'s own `_adopted` exclusion
    // (above) is the primary fix for the specific bug found live (this manager's
    // OWN pool record wrongly absorbing an adopted session), but any OTHER
    // record on disk that still lists one of these sessionIds (e.g. a stale
    // record from yet another prior boot that never got cleaned up) is pruned
    // too, so the invariant holds regardless of how a duplicate listing arose.
    this._trackRegistryOp(this._pruneStaleSessionListingsAsync(adoptedSessionIds, hostId));

    return { adapters, adoptedSessionIds, unadoptableSessionIds, compatibility };
  }

  // ONE stall-credited dial per surviving host; the live conn is parked for adoptHost.
  async dialHostState(record, { timeoutMs = this._adoptDialTimeoutMs } = {}) {
    const hostId = String(record?.hostId || '');
    let connection = null;
    const result = await dialHostState({
      dial: _dialControlSocketWithRetry, record, isProcessAlive, timeoutMs, serverBootId: this._serverBootId,
      onFrame: (msg) => { this._routeAdoptedFrame(hostId, msg, connection); },
    });
    connection = result.conn || null;
    if (result.ok) { this.releasePreDialed(hostId); this._preDialed.set(hostId, result); }
    return result;
  }

  // Replace this adopted, upgrade-pending host with a successor; see lib/host-handoff-orchestrator.js.
  handoffHost(hostId, options) { return handoffOrchestrator.handoffHost(this, hostId, options); }

  // Drops the parked connection for hostId (every parked one when omitted).
  releasePreDialed(hostId) {
    for (const id of hostId === undefined ? [...this._preDialed.keys()] : [hostId]) {
      try { this._preDialed.get(id)?.conn.destroy(); } catch { /* expected: already gone */ }
      this._preDialed.delete(id);
    }
  }

  async shutdownSession(hostId, sessionId, { timeoutMs = 1500 } = {}) {
    const live = [...this.hosts.values()].find((h) => h._hostId === hostId && h._socketConn && !h._socketConn.destroyed);
    const conn = live ? live._socketConn : this._hostConns.get(hostId); // Retire ONE session; a parked conn is closed after use
    const ok = await shutdownHostSession({ conn, waiters: this._shutdownSessionWaiters, write: _writeFrame, sessionId, timeoutMs });
    if (!live && conn) { this._hostConns.delete(hostId); conn.destroy(); }
    return ok;
  }

  // See lib/adopted-host-redial.js (this file is at its size ceiling).
  _redialAdoptedHost(hostId, socketPath) {
    redialAdoptedHost(this, hostId, socketPath, _dialControlSocketWithRetry, this._adoptDialTimeoutMs);
  }

  // Scan every OTHER on-disk host record and drop any of
  // `sessionIds` found in it -- `keepHostId` is the ONE record allowed to keep
  // them (the host that was just adopted/refreshed). Fire-and-forget, never
  // throws into the caller; a read/write failure here just means a stale
  // listing survives until the next boot's reconcile sweep, same failure
  // posture as every other registry write in this file.
  async _pruneStaleSessionListingsAsync(sessionIds, keepHostId) {
    if (!this.dataDir || !Array.isArray(sessionIds) || !sessionIds.length) return;
    try {
      const records = await listHostRecords(this.dataDir);
      for (const rec of records) {
        if (!rec || rec.hostId === keepHostId || this.isRecoveryProtectedHost?.(rec.hostId)) continue;
        const ids = Array.isArray(rec.sessionIds) ? rec.sessionIds : [];
        const pruned = ids.filter((id) => !sessionIds.includes(id));
        if (pruned.length === ids.length) continue;
        await writeHostRecord(this.dataDir, { ...rec, sessionIds: pruned, updatedAt: Date.now() });
      }
    } catch (err) {
      this.logger.warn?.(`[session-host-registry] stale-session-listing prune failed: ${err?.message || err}`);
    }
  }

  // Dispatch for frames arriving on an ADOPTED host's
  // connection -- pooled OR dedicated, both now route here rather than through
  // _handlePoolMessage's manager-global pool special cases. Scoped by hostId so a manager that has adopted more
  // than one host at once routes each connection's frames only to its own adapter(s).
  // The synchronous dispatch runs under the watchdog op stamp `host:frame:<type>`. The inner
  // call is spelled through the prototype so the unit test's minimal fake `this` (which carries no
  // manager methods) still routes; a fake with no `_perfTracker` simply never stamps.
  _routeAdoptedFrame(hostId, msg, originConnection) {
    return _withHostFrameOp(this._perfTracker, msg,
      () => SessionHostManager.prototype._routeAdoptedFrameInner.call(this, hostId, msg, originConnection));
  }

  _routeAdoptedFrameInner(hostId, msg, originConnection) {
    if (!msg || typeof msg !== 'object') return;
    const sessionId = String(msg.sessionId || '');
    if (msg.type === 'host-threadpool') { this._handleThreadpoolFrame(hostId, msg); return; } // Host-wide (no sessionId) -- an adopted stalled host must reach the ledger
    if (msg.type === 'shutdown-session-ack') { this._shutdownSessionWaiters.get(sessionId)?.(true); return; }
    if (String(msg.type).startsWith('handoff-')) { handoffOrchestrator.routeFrame(this, hostId, msg); return; }
    const adapter = sessionId ? this.hosts.get(sessionId) : null;
    if (msg.type === 'input-ack' && (!originConnection || adapter?._socketConn !== originConnection)) return;
    if (adapter && adapter._hostId === hostId) adapter._handleChildMessage(msg);
  }

  // Round-trip the mirrors report out of the pooled host
  // process. Follows the existing request/response shape (compare
  // HeadlessTerminalRouter.refreshStatus's `_statusWaiters` pattern above) instead of
  // inventing a new transport: post a sessionId-less 'headless' envelope carrying
  // { type: 'mirrors-report', requestId }, and resolve when _handlePoolMessage sees the
  // matching 'mirrors-report-result'. Resolves to [] (not a rejection) on timeout / no
  // pool / send failure — a diagnostics route must never throw because the mirror
  // report was slow.
  requestPoolMirrorsReport(timeoutMs = 1000) {
    return this._poolRequest({
      type: 'mirrors-report',
      emptyResult: [],
      timeoutMs,
    }).then((result) => (Array.isArray(result?.mirrors) ? result.mirrors : []));
  }

  // The SAME 'mirrors-report' op as requestPoolMirrorsReport above already
  // carries `frameEmitterSessions`/`archivePool` as sibling fields (lib/headless-term-
  // service.js's 'mirrors-report' case) -- this issues its own round trip (a fresh
  // requestId) rather than sharing a promise with requestPoolMirrorsReport, keeping the
  // two callers independent (one wants the array, one wants the pool gauges) and leaving
  // requestPoolMirrorsReport's plain-array resolution untouched (the parity contract).
  // Resolves to zeroed gauges (never rejects) when unpooled/down/timed out, same failure
  // posture as every other _poolRequest wrapper here.
  requestPoolPoolsReport(timeoutMs = 1000) {
    return this._poolRequest({
      type: 'mirrors-report',
      emptyResult: { mirrors: [] },
      timeoutMs,
    }).then((result) => ({
      frameEmitterSessions: Number(result?.frameEmitterSessions) || 0,
      archivePendingRows: Number(result?.archivePool?.pendingRows) || 0,
      archivePendingBytes: Number(result?.archivePool?.pendingBytes) || 0,
      archiveDroppedRows: Number(result?.archivePool?.droppedRows) || 0,
    }));
  }

  // Ask the pooled host to shrink every BACKGROUND/HIDDEN session's mirror to
  // `targetRows`, and report how many rows that relocated from RAM into the on-disk archive.
  // Deliberately the same request/response shape as requestPoolMirrorsReport above, including
  // its failure posture: resolves (never rejects) on timeout / no pool / send failure, because
  // memory relief must not be able to throw into the lifecycle sweep -- the shared RPC layer changes only
  // what a timeout resolves TO (marked, not fabricated; see _poolRequest).
  // Visible sessions are refused inside the host (lib/headless-term-service.js's
  // _shrinkMirror) rather than filtered here -- the guard belongs next to the mutation.
  //
  // Single-flight -- the two production cadences (capacity-pressure timer and
  // lifecycle-warn sweep) can overlap, and each sweep budget is sized assuming it runs alone.
  // A second caller while one is in flight gets the SAME promise/result as the first; its
  // targetRows is ignored (both production callers pass MIRROR_BACKGROUND_ROWS, so this never
  // silently changes behavior in practice).
  requestPoolTrimMirrors({ targetRows, timeoutMs = 1000 } = {}) {
    if (this._trimMirrorsInFlight) return this._trimMirrorsInFlight;
    const payload = {};
    if (Number.isFinite(Number(targetRows))) payload.targetRows = Number(targetRows);
    const promise = this._poolRequest({
      type: 'trim-mirrors',
      payload,
      emptyResult: EMPTY_TRIM_MIRRORS_RESULT,
      timeoutMs,
    }).finally(() => {
      if (this._trimMirrorsInFlight === promise) this._trimMirrorsInFlight = null;
    });
    this._trimMirrorsInFlight = promise;
    return promise;
  }

  // The shared machinery behind both pool RPCs above -- one waiter map (per
  // type), one seq, one close-drain loop (see terminateAll), one dispatch branch (see
  // _handlePoolMessage). `emptyResult` is what a no-pool / send-failure / timeout resolves to;
  // on timeout it is additionally marked `{ ...emptyResult, timedOut: true }` and this
  // requestId is tombstoned so a late real reply increments poolRpcLateResults and logs a
  // warning instead of being silently dropped (the defect the tombstones fix). On arrival, the
  // result is `{ ...emptyResult, ...inner }` (minus IPC framing keys) -- a full spread-through,
  // never a field-by-field rebuild, so new host fields survive automatically.
  _poolRequest({ type, payload = {}, emptyResult, timeoutMs = 1000 }) {
    const emptyForType = Array.isArray(emptyResult) ? { mirrors: emptyResult } : emptyResult;
    if (!this.usePool || !this._poolChild || this._poolClosed) return Promise.resolve(emptyForType);
    const waiters = this._poolRpcWaiters[type];
    const requestId = `${type}-${Date.now()}-${++this._poolRpcSeq[type]}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiters.delete(requestId);
        this._tombstone(type, requestId);
        resolve({ ...emptyForType, timedOut: true });
      }, Math.max(1, Number(timeoutMs) || 1000));
      timer.unref?.();
      waiters.set(requestId, { resolve, timer, emptyResult: emptyForType });
      const message = { type, requestId, ...payload };
      const ok = this._postToPool({ type: 'headless', sessionId: '', message });
      if (!ok) {
        clearTimeout(timer);
        waiters.delete(requestId);
        resolve(emptyForType);
      }
    });
  }

  // Remember a requestId whose timeout already resolved, so the eventual
  // late reply (see _handlePoolMessage) is counted instead of vanishing into a dead map
  // lookup. FIFO-capped so a run of never-answered requests can't leak memory.
  _tombstone(type, requestId) {
    const tombstones = this._poolRpcTombstones[type];
    tombstones.set(requestId, true);
    while (tombstones.size > POOL_RPC_LATE_TOMBSTONE_CAP) {
      const oldest = tombstones.keys().next().value;
      tombstones.delete(oldest);
    }
  }

  prewarmPool() {
    if (!this.usePool) return false;
    return !!this._ensurePool();
  }

  _poolPid() {
    return this._poolChild?.pid || 0;
  }

  _ensurePool() {
    if (!this.usePool) return null;
    if (this._poolChild && !this._poolClosed && this._poolChild.connected) return this._poolChild;
    // CTM_HOST_CONTROL_SOCKET must be set in
    // the fork() env call, but the hostId ('pool-' + child.pid) is
    // only knowable AFTER fork() returns (pid is OS-assigned). Use a
    // manager-scoped generation counter for the actual .sock filename instead
    // -- the registry record still gets hostId='pool-<pid>' below, and every
    // reader (probeHostAlive et al.) dials record.socketPath directly rather
    // than reconstructing it from hostId, so this doesn't cost callers
    // anything. Only set when this.dataDir was supplied (see constructor) --
    // zero behavior change for any caller that doesn't pass one.
    // Filename also carries the boot slug: without it, a
    // pool host from a PREVIOUS server boot that is still alive and
    // listening on this exact generation-numbered path would have its live
    // socket unlinked by the new boot's worker before any adoption ever
    // gets a chance.
    const poolGen = ++this._poolForkSeq;
    const _poolSock = this.dataDir ? resolveHostSocketPath(this.dataDir, `pool-${this._bootSlug()}-gen${poolGen}.sock`) : null; // SOCKPATH
    const poolEndpoint = _poolSock ? _poolSock.endpoint : null;
    // A pipe's secret must never reach the child through the environment -- a session's own
    // processes inherit that environment -- so only a Unix socket path is exported there; the endpoint
    // object itself travels in the fork IPC init frame below.
    const socketPath = poolEndpoint && poolEndpoint.kind === 'unix' ? poolEndpoint.address : '';
    // The one frame the pool child adopts its control endpoint from. Its non-secret
    // marker tells the child to WAIT for that frame instead of reporting `ready` with no endpoint.
    const ipcInit = !!(poolEndpoint && poolEndpoint.kind !== 'unix');
    if (_poolSock?.fallback) console.error(`[session-host-pool] control socket for gen${poolGen} using fallback short path: ${_poolSock.reason}`);
    const childEnv = {
      ...process.env,
      CTM_PROCESS_ROLE: 'ctm-session-host-pool',
    };
    // See the matching comment in _startDedicated -- never
    // let an inherited orphan-exit opt-in leak into a detached+unref'd host child.
    delete childEnv.CTM_EXIT_IF_ORPHANED;
    if (socketPath) childEnv.CTM_HOST_CONTROL_SOCKET = socketPath;
    if (ipcInit) childEnv.CTM_HOST_CONTROL_ENDPOINT = 'ipc';
    if (this.scrollbackDir) childEnv.CTM_HOST_SNAPSHOT_DIR = this.scrollbackDir;
    const logFd = _openHostLogFd(this.dataDir, `pool-${this._bootSlug()}-gen${poolGen}`);
    const child = fork(this.poolPath, [], {
      cwd: path.resolve(__dirname, '..'),
      execPath: resolveRealNode(),
      env: childEnv,
      execArgv: forkExecArgv('ctm.sessionHostPool', []),
      serialization: 'advanced',
      // Same detach/unref rationale as _startDedicated.
      // survivorOptions() -- on win32 `detached` alone opens a console window per host, so the
      // seam adds windowsHide; POSIX is exactly today's { detached: true }.
      ...survivorOptions({ platform: this._platform }),
      stdio: ['ignore', logFd, logFd, 'ipc'],
    });
    child.unref();
    // See the matching comment in _startDedicated -- the
    // open IPC channel itself needs its own unref() for the parent to be able
    // to exit independently of this pool child.
    child.channel?.unref?.();
    // The endpoint (a win32 pipe, secret included) is handed over the fork IPC channel, never
    // in the child's environment. Sent before the pool's own frames so it is the first init frame.
    if (ipcInit) {
      child.send({ type: 'host-endpoint', v: 1, endpoint: poolEndpoint }, () => { /* expected: a dead channel is the child's own failure to report */ });
    }
    this._poolChild = child;
    this._poolClosed = false;
    this._poolHostId = `pool-${child.pid}`;
    // Own scope; no frame reaches the pool until it settles.
    this._poolScopeUnit = null;
    this._poolScopeReason = null;
    this._poolScopePending = false;
    this._poolScopeMove = _startScopeMove(child, `pool-${child.pid}`, this._poolHostId, this.logger, (r) => {
      if (this._poolChild === child) { this._poolScopePending = false; this._poolScopeUnit = r.unit; this._poolScopeReason = r.reason; }
    });
    this._poolScopePending = !!this._poolScopeMove;
    this._poolEndpoint = poolEndpoint;
    this._poolSocketPath = poolEndpoint ? poolEndpoint.address : '';
    // Pool-wide control flip, same shape as the dedicated
    // host's per-adapter dial in _startDedicated.
    this._poolTransport = 'ipc';
    this._poolSocketConn = null;
    if (poolEndpoint) {
      _dialControlSocketWithRetry(poolEndpoint, {
        serverBootId: this._serverBootId,
        onFrame: (msg) => this._handlePoolMessage(msg, child),
      }).then((conn) => {
        if (this._poolChild !== child || this._poolClosed) {
          try { conn.destroy(); } catch { /* expected: already gone */ }
          return;
        }
        this._poolSocketConn = conn;
        this._poolTransport = 'socket';
        conn.on('close', () => {
          if (this._poolSocketConn === conn) { this._poolSocketConn = null; this._poolTransport = 'ipc'; }
        });
      }).catch((err) => {
        if (this._poolChild !== child) return;
        this.logger.warn?.(`[session-host-pool] control socket hello failed: ${err.message}`);
        const failErr = new Error('session host pool control socket hello failed');
        failErr.code = 'SESSION_HOST_POOL_SOCKET_HELLO_TIMEOUT';
        this._emitHostError('', failErr);
        try { child.kill('SIGTERM'); } catch { /* expected: already gone */ }
      });
    }
    child.stdout?.on('data', (buf) => {
      const text = String(buf || '').trimEnd();
      if (text) this.logger.log?.(`[session-host-pool] ${text}`);
    });
    child.stderr?.on('data', (buf) => {
      const text = String(buf || '').trimEnd();
      if (text) this.logger.warn?.(`[session-host-pool] ${text}`);
    });
    child.on('message', (msg) => {
      if (this._poolTransport === 'socket') return;
      this._handlePoolMessage(msg, child);
    });
    child.on('error', (err) => {
      this.logger.warn?.(`[session-host-pool] process error: ${err.message}`);
      this._emitHostError('', err);
    });
    child.on('exit', (code, signal) => {
      // Capture BEFORE this._poolHostId is cleared below, so the
      // expected-exit check further down still has something to look up.
      const exitingPoolHostId = this._poolHostId;
      if (this._poolChild === child) {
        this._poolChild = null;
        this._poolClosed = true;
        this._poolTransport = 'ipc';
        this._poolSocketConn = null;
      }
      // A deliberate empty-pool exit (message flag OR the
      // designated exit code, belt-and-suspenders for a lost message) is
      // expected -- log at most a quiet info line, never the warn-level
      // "unexpectedly down" treatment a real crash gets. It only ever fires
      // with zero sessions in THIS manager's own pool; adopted adapters from a
      // surviving foreign pool can still share `this.hosts`, so exclude them below.
      const wasEmptyExit = this._poolEmptyExit || code === POOL_EMPTY_EXIT_CODE;
      this._poolEmptyExit = false;
      // Clear + delete the registry record BEFORE the per-host unregister
      // loop below (which would otherwise try to rewrite a now-stale pool
      // record for each host it unregisters -- the `this._poolHostId` guard
      // there is what makes that a no-op once cleared here).
      if (this._poolHostId) {
        this._removeHostRecordAsync(this._poolHostId);
        this._poolHostId = '';
        this._poolSocketPath = '';
        this._poolEndpoint = null;
      }
      // A linger-expiry exit (code 89) is ALSO deliberate -- the host
      // chose to die after its TTL because nothing reconnected -- and must not
      // feed the crash cap any more than the empty-pool exit above does. Only a
      // truly unexpected exit (crashed, OOM-killed, kill -9'd) counts as a death.
      const wasLingerExpiry = code === HOST_LINGER_EXPIRED_EXIT_CODE;
      // An exit we deliberately caused (e.g.
      // server.js's boot-reconcile orphan sweep marking this exact hostId via
      // expectHostExit() right before shutting it down) must never be recorded as
      // an unexpected crash either -- same exclusion shape as the two above. In
      // practice this hostId should never equal a live `this._poolChild`'s own
      // hostId (the orphan sweep never targets a host this manager owns),
      // so this consumes to false for every real production exit of the manager's
      // OWN pool; it exists for the belt-and-suspenders case only.
      const wasExpected = !!exitingPoolHostId && this._expectedExitHostIds.delete(exitingPoolHostId);
      if (wasEmptyExit) {
        this.logger.log?.('[session-host-pool] exited idle (empty pool) -- will re-fork on next session create');
      } else if (wasLingerExpiry) {
        this.logger.log?.('[session-host-pool] linger TTL expired -- exited as designed');
      } else if (code === HOST_HANDOFF_EXIT_CODE) {
        this.logger.log?.('[session-host-pool] exited after host-handoff release (host-handoff) -- not a crash');
      } else if (wasExpected) {
        this.logger.log?.('[session-host-pool] exited as expected (deliberate sweep/shutdown) -- not counted as a crash');
      } else {
        this.logger.warn?.(`[session-host-pool] process exited unexpectedly (code=${code ?? ''} signal=${signal ?? ''})`);
        this._recordHostCrashAsync();
        this._emitDiagnostic('host-crash', { kind: 'pool', code: code ?? null, signal: signal || null });
      }
      // Announce the death so the primary's readiness ledger
      // drops this hostId. Without it the per-hostId misses outlived the host, and
      // since a hostId is `pool-<pid>`, a LATER host reusing that pid inherited the
      // dead one's miss count and could be killed on its first deadline miss.
      if (exitingPoolHostId) {
 // announce only --
        // the constructor's single 'host-exit' listener owns dropping this hostId's
        // frame clock (with its ledger entry), so a later host reusing the same
        // `pool-<pid>` id can never inherit it. No inline delete here.
        this.emit('host-exit', { hostId: exitingPoolHostId, kind: 'pool' });
      }
      for (const host of Array.from(this.hosts.values())) {
        if (!host._pooled || host._adopted || host.closed || host._hostId !== exitingPoolHostId && host._hostId) continue; // A re-pointed adapter no longer belongs to this exiting pool
        host.closed = true;
        this._unregister(host.sessionId, host);
        const err = new Error(`session host pool exited (${signal || code || 0})`);
        err.code = 'SESSION_HOST_POOL_EXITED';
        host._events.emit('host-error', err);
        host._emitExitOnce({
          exitCode: Number.isFinite(code) ? code : 1,
          signal: signal || null,
          hostClosed: true, reason: wasExpected ? 'host-shutdown' : 'pool-exited', // Every adapter of an exiting pool lost its host, whatever the cause
        });
      }
    });
    return child;
  }

  _postToPool(message) {
    const child = this._ensurePool();
    // Hold frames for a pool whose scope move is still in flight (registration order preserved).
    if (child && this._poolScopePending && this._poolScopeMove) {
      this._poolScopeMove.then(() => { this._postToPool(message); });
      return true;
    }
    // An absent/closed pool posts nothing -- recorded as a refusal, joined CONSERVATIVELY below.
    if (!child || this._poolClosed) { notePostRefusal(message); return false; }
    // Once the pool's control flip has succeeded, ALL
    // control + data goes over the socket -- IPC is no longer used to send.
    if (this._poolTransport === 'socket' && this._poolSocketConn && !this._poolSocketConn.destroyed) {
      return postSelectedSocket(() => this._poolSocketConn, message, (err) => this._emitHostError(message?.sessionId || '', err));
    }
    return postIpcFrameObserved(child, message, (err) => this._emitHostError(message?.sessionId || '', err)).posted;
  }
  _handlePoolMessage(msg, sourceChild = null) {
    return _withHostFrameOp(this._perfTracker, msg,
      () => SessionHostManager.prototype._handlePoolMessageInner.call(this, msg, sourceChild));
  }

  _handlePoolMessageInner(msg, sourceChild = null) {
    if (sourceChild && sourceChild !== this._poolChild) return;
    if (!msg || typeof msg !== 'object') return;
    // The own pool's handoff frames arrive HERE (its control socket dial's
    // onFrame), not through _routeAdoptedFrame -- without this branch they were dropped and the
    // handoff timed out into the revive that killed every agent. Same sink as the adopted path.
    if (String(msg.type).startsWith('handoff-')) { handoffOrchestrator.routeFrame(this, this._poolHostId, msg); return; }
    if (msg.type === 'ready') {
      this._poolClosureHash = String(msg.closureHash || '');
      this._learnOwnHostClosure(this._poolHostId, { pid: this._poolPid(), socketPath: this._poolSocketPath }, msg.closureHash);
      // First writeHostRecord for the pool -- sessionIds is whatever is
      // already routed at this instant (normally empty; prewarmPool() forks
      // before any session exists).
      this._refreshPoolHostRecordAsync();
      return;
    }
    if (msg.type === 'empty-exit') {
      // The pool is telling us it is about to exit ON PURPOSE
      // (zero sessions, past CTM_HOST_POOL_EMPTY_EXIT_MS). Consumed by the
      // 'exit' handler below so it can skip the crash-warning log.
      this._poolEmptyExit = true;
      return;
    }
    // The pool replies once every hosted session has been torn down and its
    // own headless.close() has run, so terminateAll() can wait for that instead of
    // always racing a blind SIGTERM against the pool's own in-flight shutdownAll().
    if (msg.type === 'shutdown-all-ack') {
      this.emit('shutdown-all-ack');
      return;
    }
 // pool-wide
    // (no sessionId -- one threadpool serves every hosted session), so this is handled
    // here rather than falling through to the per-session dispatch below.
    if (msg.type === 'host-threadpool') {
      this._handleThreadpoolFrame(this._poolHostId || `pool-${msg.pid}`, msg);
      return;
    }
    const sessionId = msg.sessionId || msg.message?.sessionId || '';
    const host = sessionId ? this.hosts.get(sessionId) : null;
    if (host) {
      if (msg.type === 'started') {
        host.hostPid = this._poolPid();
        host.pid = msg.pid || host.hostPid || host.pid;
      }
      host._handleChildMessage(msg);
      return;
    }
    if (msg.type === 'headless-message') {
      const inner = msg.message || {};
      // One dispatch branch for both pool RPCs, keyed by result type. Result
      // pass-through by construction: `{ ...emptyResult, ...inner }` minus IPC framing keys,
      // never a field-by-field rebuild -- new host fields (sessionsDeferred, targetRows,
      // sweepRowBudget, ...) survive automatically instead of needing another hand-added line.
      const rpcType = inner.type === 'mirrors-report-result' ? 'mirrors-report'
        : inner.type === 'trim-mirrors-result' ? 'trim-mirrors'
        : null;
      if (rpcType) {
        const requestId = String(inner.requestId || '');
        const waiters = this._poolRpcWaiters[rpcType];
        const waiter = waiters.get(requestId);
        if (waiter) {
          waiters.delete(requestId);
          clearTimeout(waiter.timer);
          const { type: _t, requestId: _r, ...fields } = inner;
          waiter.resolve({ ...waiter.emptyResult, ...fields });
          return;
        }
        // The waiter is gone because its timeout already fired and resolved
        // a marked empty result. This late arrival must not vanish silently -- count it and
        // log once, so a timed-out sweep whose real answer shows up after the deadline is
        // still visible to whoever is watching poolRpcLateResults / the console.
        const tombstones = this._poolRpcTombstones[rpcType];
        if (tombstones.has(requestId)) {
          tombstones.delete(requestId);
          this.poolRpcLateResults[rpcType] = (this.poolRpcLateResults[rpcType] || 0) + 1;
          console.warn(`[pool-rpc] late ${inner.type} after timeout (requestId=${requestId})`);
          return;
        }
      }
      // The pool's own arrival stamp for a frame with no routed adapter above --
      // same helper, so a pooled frame and a dedicated one answer the same question.
      this._emitHeadlessMessage(_stampMainArrival(inner));
    } else if (msg.type === 'host-diagnostic') { hostDiagnosticFrame(this, sessionId, msg); // no adapter routed yet (successor restore)
    } else if (msg.type === 'host-error') {
      const err = new Error(msg.message || 'session host pool error');
      err.code = msg.code || 'SESSION_HOST_POOL_ERROR';
      this._emitHostError(sessionId, err);
    }
  }
}); }, 'class');

function createSessionHostManager(options = {}) {
  return new SessionHostManager(options);
}

function createHeadlessTerminalRouter(options = {}) {
  return new HeadlessTerminalRouter(options);
}
// @a4-epilogue-begin
srv.$provide({
  get SessionHostManager() { return SessionHostManager; },
  get createSessionHostManager() { return createSessionHostManager; },
  get createHeadlessTerminalRouter() { return createHeadlessTerminalRouter; },
}, 'cff');
}; // @a4-epilogue-end
