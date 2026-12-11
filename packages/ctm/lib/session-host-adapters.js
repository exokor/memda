'use strict';

// Hosted PTY handles and the headless router retain their live manager references.
const { createOwnedInputFrame } = require('./host-input-ack');
const { EventEmitter } = require('node:events');
const { fork: forkProcess } = require('node:child_process');
const path = require('node:path');
const { resolveRealNode } = require('./real-node');
const { hostDiagnosticFrame } = require('./host-diagnostic-frame');
const { resolveHostSocketPath } = require('./host-registry');
const { survivorOptions } = require('@memda/shared/platform/process-tree.js'); // Host spawn options
const { dialControlSocketWithRetry: _dialControlSocketWithRetry } = require('./host-control-dial');
const { postIpcFrameObserved, postSelectedSocket, notePostRefusal, withAdapterPostObservation, forwardPostObservation, observeAdapterWrite } = require('./hosted-input-dispatch');
const { headlessMissingReplies } = require('./headless-missing-reply');
const { withHostExitCause } = require('./host-exit-cause');
const { applyStartedModelHostReceipt } = require('./model-host-receipt');
const { launchEnvironmentMetadata } = require('./launch-environment');
const {
  _openHostLogFd,
  DEFAULT_START_TIMEOUT_MS,
  DEFAULT_KILL_TIMEOUT_MS,
  _durationMs,
  _sleep,
  TERMINATE_ACK_TIMEOUT_MS,
  _stampMainArrival,
  _startScopeMove,
} = require('./session-host-helpers');
const { perfTrackerSingleton, withHostFrameOp: _withHostFrameOp } = require('./perf-tracker-singleton'); // Host-frame op stamp

class HostedPtyAdapter {
  constructor(options = {}) {
    if (!options.sessionId) throw new Error('HostedPtyAdapter requires sessionId');
    this.sessionId = options.sessionId;
    this.cmd = options.cmd;
    this.args = Array.isArray(options.args) ? options.args : [];
    this.cwd = options.cwd;
    this.env = options.env;
    // The per-spawn launch-environment record this host is told to carry (undefined when the
    // spawn sent none -- an older CTM, or a legacy adapter).
    this.launchEnvironment = launchEnvironmentMetadata(options.launchEnvironment).launchEnvironment;
    this.cols = Number(options.cols || 120) || 120;
    this.rows = Number(options.rows || 30) || 30;
    this.initialHeadlessData = typeof options.initialHeadlessData === 'string' ? options.initialHeadlessData : '';
    this.initialHeadlessSeed = { aligned: options.initialHeadlessSeedAligned === true, seamRow: Number.isFinite(options.initialHeadlessForwardDriftSeamRow) ? options.initialHeadlessForwardDriftSeamRow : null };
    this.outputEpoch = String(options.outputEpoch || '');
    this.suppressPtyHeadlessUntilInput = !!options.suppressPtyHeadlessUntilInput;
    this.pid = 0;
    this.hostPid = 0;
    this.started = false;
    this.closed = false;
    this._events = new EventEmitter();
    this._manager = options.manager;
    this._logger = options.logger || console;
    // The watchdog op-stamp tracker for this host's frames — the process singleton unless the
    // caller (SessionHostManager#createPty/adoptHost) injected one, or opted out with a falsy one.
    this._perfTracker = options.perfTracker === undefined ? perfTrackerSingleton() : options.perfTracker;
    // The platform the control endpoint is resolved for. Defaults to process.platform so
    // every existing caller is unchanged; a test drives the win32 branch from Linux with 'win32'.
    this._platform = options.platform || process.platform;
    // Seams for the dedicated-host spawn: the module-level fork() and dial are the production halves,
    // injected here so a test can capture the child env and the init frame without a real process.
    this._fork = typeof options.forkImpl === 'function' ? options.forkImpl : forkProcess;
    this._dial = typeof options.dialImpl === 'function' ? options.dialImpl : _dialControlSocketWithRetry;
    this._workerPath = options.workerPath || path.resolve(__dirname, '..', 'workers', 'session-host-process.js');
    this._pooled = options.pooled === true;
    this._startTimeoutMs = _durationMs(options.startTimeoutMs, DEFAULT_START_TIMEOUT_MS);
    this._killTimeoutMs = _durationMs(options.killTimeoutMs, DEFAULT_KILL_TIMEOUT_MS);
    this._killExitTimer = null;
    this._headlessReady = options.headlessReady !== false;
    // node-pty may terminate immediately (invalid resume identity, missing binary, etc.) before
    // server.js finishes constructing the logical session and subscribes to onExit. EventEmitter
    // alone drops that edge forever; retain the single terminal fact so late lifecycle owners get
    // Promise-like delivery without fabricating a second exit.
    this._exitEvent = null;
    this._child = null;
    if (options.autoStart !== false) this._start();
  }

  _start() {
    if (this._pooled) return this._startPooled();
    return this._startDedicated();
  }
  _startPooled() {
    // The pool is FORKED here, before its pid is adopted, never left to the `_postToPool()` below: that
    // call ensures the pool itself, so a server whose boot prewarm did not happen (server/init/05.js
    // skips it, or its `try` swallowed a fork failure) published `pid: 0` on its FIRST create -- the
    // `created` frame is built synchronously, before the pool's own `started` reply could correct it --
    // and a real pid on every later one. Forking first makes the frame truthful for that first session
    // too; the `_postToPool()` below then reuses the pool this just created.
    this._manager?._ensurePool?.();
    this.hostPid = this._manager?._poolPid() || 0;
    this.pid = this.hostPid;
    const ok = this._manager?._postToPool({
      type: 'start',
      sessionId: this.sessionId,
      cmd: this.cmd,
      args: this.args,
      cwd: this.cwd,
      env: this.env,
      launchEnvironment: this.launchEnvironment,
      cols: this.cols,
      rows: this.rows,
      initialHeadlessData: this.initialHeadlessData,
      initialHeadlessSeed: this.initialHeadlessSeed,
      outputEpoch: this.outputEpoch,
      suppressPtyHeadlessUntilInput: this.suppressPtyHeadlessUntilInput,
    });
    if (!ok) {
      const err = new Error('session host pool is not available');
      err.code = 'SESSION_HOST_POOL_UNAVAILABLE';
      this._events.emit('host-error', err);
      this._manager?._emitHostError(this.sessionId, err);
    }
  }
  _startDedicated() {
    // A dedicated host is one hostId == this
    // sessionId. socketPath/CTM_HOST_CONTROL_SOCKET is transport bootstrap
    // handed to the child at fork time, not a feature flag -- only set when
    // the manager was given a dataDir (server.js's data dir); tests that
    // construct a manager without one get exactly today's env, zero change.
    // Filename carries the manager's serverBootId slug:
    // without it, a host from a PREVIOUS server boot that is still alive and
    // listening on this exact path would have its live socket unlinked by
    // the new boot's worker before any adoption ever gets a chance.
    const dataDir = this._manager?.dataDir || '';
    const bootSlug = this._manager?._bootSlug() || '';
    const _dedicatedSock = dataDir ? resolveHostSocketPath(dataDir, `${this.sessionId}-${bootSlug}.sock`, { platform: this._platform }) : null; // SOCKPATH: length-safe resolve
    const socketPath = _dedicatedSock ? _dedicatedSock.path : '';
    const endpoint = _dedicatedSock ? _dedicatedSock.endpoint : null;
    if (_dedicatedSock?.fallback) console.error(`[session-host] control socket for ${this.sessionId} using fallback short path: ${_dedicatedSock.reason}`);
    this._hostId = this.sessionId;
    this._socketPath = socketPath; // The unix path, '' for a win32 pipe (which has no filesystem path)
    this._endpoint = endpoint; // The platform seam's endpoint -- { kind:'unix', address } or { kind:'pipe', address, id, secretHex }
    // Control-flip state -- 'ipc' until this adapter's own socket dial
    // (below) hellos successfully, then 'socket' for the rest of this host's
    // life. Gated identically to socketPath: a manager without a dataDir never
    // dials anything and stays on 'ipc' forever (today's exact behavior).
    this._transport = 'ipc';
    this._socketConn = null;
    const childEnv = {
      ...process.env,
      CTM_PROCESS_ROLE: 'ctm-session-host',
    };
    // Never let an inherited orphan-exit opt-in leak into a
    // host child -- nothing in this repo reads it today, but the whole point of
    // detached+unref is that this process outlives the manager, so it must not
    // inherit a flag that would make it self-terminate on exactly that condition.
    delete childEnv.CTM_EXIT_IF_ORPHANED;
    if (socketPath) childEnv.CTM_HOST_CONTROL_SOCKET = socketPath;
    // The non-secret marker that pairs with the init frame below -- it tells this
    // child to WAIT for the endpoint instead of reporting `ready` with none.
    if (endpoint && endpoint.kind !== 'unix') childEnv.CTM_HOST_CONTROL_ENDPOINT = 'ipc';
    if (this._manager?.scrollbackDir) childEnv.CTM_HOST_SNAPSHOT_DIR = this._manager.scrollbackDir;
    const logFd = _openHostLogFd(dataDir, this._hostId);
    // The injected spawn half (this._fork is the module-level fork() in production). Bound to the name
    // `fork` so the spawn call keeps its reviewed main-thread launch site (lib/main-thread-lint-exemptions.json).
    const fork = this._fork;
    const child = fork(this._workerPath, [], {
      cwd: path.resolve(__dirname, '..'),
      // Spawn workers from the real node, never the self-signed bundle clone — see
      // lib/real-node.js. One per session, so this is the dominant restart-storm multiplier.
      execPath: resolveRealNode(),
      env: childEnv,
      execArgv: [],
      serialization: 'advanced',
      // Detached + unref decouples the host's OS lifetime
      // from this manager's -- the fork IPC channel itself stays open (it is
      // still the bootstrap + fallback transport; see the control-flip dial
      // below), only stdio inheritance and process-group membership change.
      // survivorOptions() -- on win32 `detached` alone opens a console window per host,
      // so the seam adds windowsHide; POSIX is exactly today's { detached: true }.
      ...survivorOptions({ platform: this._platform }),
      stdio: ['ignore', logFd, logFd, 'ipc'],
    });
    child.unref();
    // child.unref alone does
    // NOT let the parent exit independently while the fork IPC channel is open --
    // per Node's child_process docs, the channel itself keeps a ref on the event
    // loop and needs its own unref(). Only bites long-lived non-force-exiting
    // hosts (harnesses/tests), since production force-exits, but do it properly.
    child.channel?.unref?.();
    // A win32 pipe endpoint (secret included) is handed over the fork IPC channel as the
    // first init frame, never through the child's environment -- a session's own child processes
    // inherit that environment and must not be able to read the control secret. On 'unix' the path
    // above (CTM_HOST_CONTROL_SOCKET) is the bootstrap and no frame is sent, exactly as before.
    if (endpoint && endpoint.kind !== 'unix') {
      child.send({ type: 'host-endpoint', v: 1, endpoint }, () => { /* expected: a dead channel is the child's own failure to report */ });
    }
    this._child = child;
    this.hostPid = child.pid || 0;
    this.pid = this.hostPid;
    // Own scope; frames are held until it settles (cgroup membership is inherited at fork).
    this.scopeUnit = null;
    this.scopeReason = null;
    this._scopePending = false;
    this._scopeMove = _startScopeMove(child, `host-${this._hostId}`, this._hostId, this._logger, (r) => {
      this._scopePending = false;
      this.scopeUnit = r.unit;
      this.scopeReason = r.reason;
    });
    this._scopePending = !!this._scopeMove;

    child.stdout?.on('data', (buf) => {
      const text = String(buf || '').trimEnd();
      if (text) this._logger.log?.(`[session-host:${this.sessionId.slice(0, 8)}] ${text}`);
    });
    child.stderr?.on('data', (buf) => {
      const text = String(buf || '').trimEnd();
      if (text) this._logger.warn?.(`[session-host:${this.sessionId.slice(0, 8)}] ${text}`);
    });
    // Once the control flip to the socket has succeeded,
    // IPC is no longer USED (see _post below) and inbound IPC copies of the
    // same broadcasts the socket already delivers are ignored here -- the one
    // dedupe guard correction asks for. `child.on('exit')`
    // below stays wired regardless of transport (fork() still owns real
    // process-death detection independent of the IPC channel's own state).
    child.on('message', (msg) => {
      if (this._transport === 'socket') return;
      this._handleChildMessage(msg);
    });
    child.on('error', (err) => {
      this._logger.warn?.(`[session-host:${this.sessionId.slice(0, 8)}] process error: ${err.message}`);
      this._events.emit('host-error', err);
    });
    child.on('exit', (code, signal) => {
      if (this.closed) return;
      this.closed = true;
      this._manager?._unregister(this.sessionId, this);
      if (this._hostId) this._manager?._removeHostRecordAsync(this._hostId);
      // A dedicated host's
      // death announces itself exactly like the pool's and an adopted host's, so
      // the constructor's single 'host-exit' listener drops this hostId's frame
      // clock and server.js's listener drops its readiness-ledger entry. Without it
      // both outlived the host -- and since a dedicated hostId IS the sessionId (set
      // in _startDedicated above), the next host for that session inherited the dead
      // one's ledger misses (pool-only until now). Sits AFTER
      // the `if (this.closed) return;` guard, so it fires once per host.
      if (this._hostId) this._manager?.emit?.('host-exit', { hostId: this._hostId, kind: 'dedicated' });
      this._emitExitOnce({
        exitCode: Number.isFinite(code) ? code : 1,
        signal: signal || null,
        hostClosed: true, reason: 'host-exited', // The host PROCESS is gone and no PTY exit frame explained it
      });
    });

    if (endpoint) {
      this._dial(endpoint, {
        serverBootId: this._manager?._serverBootId,
        onFrame: (msg) => this._handleChildMessage(msg),
      }).then((conn) => {
        if (this.closed) {
          try { conn.destroy(); } catch { /* expected: already gone */ }
          return;
        }
        this._socketConn = conn;
        this._transport = 'socket';
        conn.on('close', () => {
          if (this._socketConn === conn) { this._socketConn = null; this._transport = 'ipc'; }
        });
      }).catch((err) => {
        // The socket never came up within the retry
        // ladder's budget -- terminate this host and fail exactly like today's
        // spawn-failure path (host-error + a synthetic exit), never a thrown
        // exception out of createPty().
        if (this.closed) return;
        this._logger.warn?.(`[session-host:${this.sessionId.slice(0, 8)}] control socket hello failed: ${err.message}`);
        const failErr = new Error('session host control socket hello failed');
        failErr.code = 'SESSION_HOST_SOCKET_HELLO_TIMEOUT';
        this._events.emit('host-error', failErr);
        this._manager?._emitHostError(this.sessionId, failErr);
        this._emitExitOnce({ exitCode: 1, signal: null, spawnFailed: true });
        try { this._child?.kill('SIGTERM'); } catch { /* expected: already gone */ }
      });
    }

    const startTimer = setTimeout(() => {
      if (this.started || this.closed) return;
      this._logger.warn?.(`[session-host:${this.sessionId.slice(0, 8)}] start timed out after ${this._startTimeoutMs}ms`);
    }, this._startTimeoutMs);
    startTimer.unref?.();

    this._post({
      type: 'start',
      sessionId: this.sessionId,
      cmd: this.cmd,
      args: this.args,
      cwd: this.cwd,
      env: this.env,
      launchEnvironment: this.launchEnvironment,
      cols: this.cols,
      rows: this.rows,
      initialHeadlessData: this.initialHeadlessData,
      initialHeadlessSeed: this.initialHeadlessSeed,
      outputEpoch: this.outputEpoch,
      suppressPtyHeadlessUntilInput: this.suppressPtyHeadlessUntilInput,
    });
  }

  _post(message) {
    // Hold every frame (order preserved: then-callbacks run in registration order) until the scope move settled.
    if (!this._pooled && this._scopePending) {
      this._scopeMove.then(() => { this._post(message); });
      return true;
    }
    if (this._pooled) {
      // Only a truly ABSENT manager refuses here; a present manager keeps its COPY + forwarded scope.
      if (this._manager === undefined || this._manager === null) { notePostRefusal(message); return false; }
      const forwarded = { ...message, sessionId: message.sessionId || this.sessionId };
      return forwardPostObservation(message, forwarded, () => this._manager?._postToPool(forwarded)) || false;
    }
    if (this.closed) { notePostRefusal(message); return false; }
    // Once the control flip has succeeded, ALL control +
    // data goes over the socket -- IPC is no longer used to send.
    if (this._transport === 'socket' && this._socketConn && !this._socketConn.destroyed) {
      return postSelectedSocket(() => this._socketConn, message, (err) => this._events.emit('host-error', err));
    }
    // The helper owns the ONE missing/disconnected refusal AND the legacy try/send/host-error boundary.
    return postIpcFrameObserved(this._child, message, (err) => this._events.emit('host-error', err)).posted;
  }

  // The ONE choke point every host frame passes
  // through, whichever transport carried it -- a dedicated host's own IPC/control-socket `onFrame`,
  // or the manager's `_routeAdoptedFrame`/`_handlePoolMessage` routing a pooled/adopted host in. A
  // frame's synchronous dispatch therefore runs under the watchdog op stamp `host:frame:<type>`; the
  // shared wrapper's re-entrancy counter keeps a manager-routed frame at ONE stamp, and a frame with
  // no string `type` runs the body untouched. The tracker is the process singleton unless the
  // constructor was handed one (`perfTracker: null` opts out).
  _handleChildMessage(msg) {
    return _withHostFrameOp(this._perfTracker, msg,
      () => HostedPtyAdapter.prototype._handleChildMessageInner.call(this, msg));
  }

  _handleChildMessageInner(msg) {
    if (!msg || typeof msg !== 'object') return;
    // Every frame a host
    // sends -- PTY data, exit, threadpool report, serialize reply, control
    // replies -- proves it alive. Recorded under the SAME hostId the readiness
    // ledger keys on (lib/ws/state-sync.js derives it via
    // SessionHostManager.hostIdForSession), so a pooled session records under
    // its pool's `pool-<pid>`, not under its own sessionId. Cheap: one Map.set.
    this._manager?._noteHostFrame?.(this._manager?.hostIdForSession?.(this.sessionId) || this._hostId);
    switch (msg.type) {
      case 'ready':
        if (this._hostId) {
          this._manager?._writeHostRecordAsync({
            hostId: this._hostId,
            kind: 'dedicated',
            pid: this.hostPid,
            socketPath: this._socketPath,
            endpoint: this._endpoint, // A win32 pipe has no socketPath, so its record carries the endpoint
            sessionIds: [this.sessionId],
            closureHash: String(msg.closureHash || ''),
          });
          this._manager?._learnOwnHostClosure?.(this._hostId, { pid: this.hostPid, socketPath: this._socketPath, endpoint: this._endpoint }, msg.closureHash);
        }
        return;
      case 'started':
        applyStartedModelHostReceipt(this, msg);
        return;
      case 'data':
        this._events.emit('data', String(msg.data || ''));
        return;
      case 'exit':
        this._emitExitOnce({
          exitCode: Number.isFinite(msg.exitCode) ? msg.exitCode : (msg.exitSource === 'eof' ? null : 0),
          signal: msg.signal || null,
          ...(msg.exitSource ? { exitSource: msg.exitSource } : {}),
          spawnFailed: !!msg.spawnFailed,
        });
        return;
      case 'host-closed':
        if (this.closed) return;
        this.closed = true;
        this._manager?._unregister(this.sessionId, this);
        // Pooled hosts retain their mirror briefly after PTY exit and then send host-closed. The
        // ordinary `exit` message should arrive first, but an IPC loss/race must not leave the
        // parent session logically live with no process and no mirror route. Dedicated hosts
        // already provide this exact backstop from child.on('exit'). Fail closed because the
        // provider exit status is unknown; `_sawPtyExit` makes duplicate close messages idempotent.
        this._emitExitOnce({
          exitCode: 1,
          signal: null,
          hostClosed: true,
          reason: String(msg.reason || 'host-closed'),
        });
        return;
      case 'headless-message':
        // The first main-thread touch of this frame on BOTH dedicated-host
        // transports -- the IPC channel's child.on('message') and the control socket's
        // onFrame --- converge on this switch.
        this._manager?._emitHeadlessMessage(_stampMainArrival(msg.message || {}));
        return;
      case 'snapshot':
        this._headlessReady = true;
        return;
      case 'host-diagnostic': hostDiagnosticFrame(this._manager, this.sessionId, msg); return;
      case 'host-error': {
        const err = new Error(msg.message || 'session host error');
        err.code = msg.code || 'SESSION_HOST_ERROR';
        this._events.emit('host-error', err);
        this._manager?._emitHostError(this.sessionId, err);
        return;
      }
      // The host replies once its own pty.kill() + finishHostProcess() have
      // run, so terminate() can wait for confirmation instead of always racing a
      // blind SIGTERM against the child's own in-flight teardown.
      case 'shutdown-ack':
        this._events.emit('shutdown-ack');
        return;
      // A dedicated host has exactly one session, so this._hostId (== this.sessionId)
      // is the right key -- same manager-level handler the pool's frames use.
      case 'host-threadpool':
        this._manager?._handleThreadpoolFrame(this._hostId || this.sessionId, msg);
        return;
      // One ack per
      // input frame, from EITHER transport (pool: routed here via _handlePoolMessage's
      // per-session dispatch since input-ack carries sessionId; dedicated: straight off
      // this adapter's own child/socket). Forwarded to the manager's onInputAck hook --
      // server.js's _onHostInputAck is the ONLY place that stamps 'pty-written'/
      // durableInputPhase 'delivered' (never the synchronous return of write()/_post).
      case 'input-ack':
        this._manager?._handleInputAckFrame(this.sessionId, msg, this);
        return;
    }
  }

  _emitExitOnce(event) {
    if (this._sawPtyExit) return false;
    this._sawPtyExit = true;
    this.ptyClosed = true;
    if (this._manager?._expectedExitHostIds?.has(this._manager?.hostIdForSession?.(this.sessionId) || this._hostId)) event = withHostExitCause(event, { hostClosed: true, reason: 'host-shutdown' }); // A host CTM ordered down SIGHUPs every PTY it serves -- the manager's own lookup, so an OWN-POOL adapter (no `_hostId`, still registered on the frame path) is covered too
    this._exitEvent = event && typeof event === 'object'
      ? Object.freeze({ ...event })
      : Object.freeze({ exitCode: 1, signal: null });
    if (this._killExitTimer) {
      clearTimeout(this._killExitTimer);
      this._killExitTimer = null;
    }
    this._events.emit('exit', this._exitEvent);
    return true;
  }

  onData(callback) {
    this._events.on('data', callback);
    return { dispose: () => this._events.off('data', callback) };
  }

  onExit(callback) {
    if (this._exitEvent) {
      let active = true;
      const event = this._exitEvent;
      queueMicrotask(() => {
        if (active) callback(event);
      });
      return { dispose: () => { active = false; } };
    }
    this._events.on('exit', callback);
    return { dispose: () => this._events.off('exit', callback) };
  }

  onStarted(callback) {
    this._events.on('started', callback);
    return { dispose: () => this._events.off('started', callback) };
  }

  // Returns whether the
  // frame was POSTED to the host, never whether the byte was written -- that fact only
  // exists once the host's 'input-ack' frame comes back (see _handleChildMessage's
  // 'input-ack' case and the manager's onInputAck hook). `inputSeq` correlates the two.
  write(data, { inputSeq } = {}) {
    // The frame is built here exactly as before, then handed to the ACTUAL selected `_post`
    // through the observation scope, so an observed write can report what THIS route did while the
    // legacy `=== true` Boolean keeps its exact meaning. The builder binds THIS adapter's epoch.
    const message = createOwnedInputFrame(this, data, inputSeq);
    return withAdapterPostObservation(this, message, () => this._post(message)) === true;
  }

  // Observe ONE dispatch through the ACTUAL selected writer (never a prototype bypass). The
  // result is diagnostic data -- `posted` mirrors the selected writer's own legacy result and the
  // disposition says only how much this module actually saw. It is not byte-write, ack or
  // no-post proof, and it grants no caller any withdrawal authority.
  writeObserved(data, { inputSeq } = {}) {
    return observeAdapterWrite(this, () => this.write(data, { inputSeq }));
  }

  resize(cols, rows) {
    const nextCols = Number(cols || 0);
    const nextRows = Number(rows || 0);
    if (nextCols > 0) this.cols = nextCols;
    if (nextRows > 0) this.rows = nextRows;
    this._post({ type: 'resize', sessionId: this.sessionId, cols: this.cols, rows: this.rows });
  }

  // Flow control: pause/resume the underlying node-pty read stream in the host
  // process so the PTY (and thus the child program) applies real kernel
  // backpressure when a slow client's xterm write buffer fills up. The in-process
  // node-pty handle exposes pause()/resume() directly; the hosted handle forwards
  // over IPC. No-op if the child already exited.
  pause() {
    if (this.closed) return;
    this._post({ type: 'pause', sessionId: this.sessionId });
  }

  resume() {
    if (this.closed) return;
    this._post({ type: 'resume', sessionId: this.sessionId });
  }

  kill(signal, options = {}) {
    if (this.closed) return;
    this._post({ type: 'kill', sessionId: this.sessionId, signal: signal || undefined });
    if (this._pooled) {
      if (!this._sawPtyExit && !this._killExitTimer) {
        this._killExitTimer = setTimeout(() => {
          this._killExitTimer = null;
          this._emitExitOnce({
            exitCode: 1,
            signal: signal || null,
            killTimedOut: true,
          });
        }, this._killTimeoutMs);
        this._killExitTimer.unref?.();
      }
      return;
    }
    if (options.suppressHostKill === true) return;
    const child = this._child;
    const timer = setTimeout(() => {
      if (!this.closed && child && !child.killed) {
        try { child.kill('SIGKILL'); } catch {}
      }
    }, this._killTimeoutMs);
    timer.unref?.();
  }

  postHeadlessMessage(message) {
    return this._post({ type: 'headless', sessionId: this.sessionId, message });
  }

  // The old code posted 'shutdown' and
  // immediately SIGTERM'd the host child in the same tick -- a dedicated host's
  // pty.kill() + final flush + `send({type:'exit'/'shutdown-ack'})` race directly
  // against a signal that can interrupt any of that. Waiting (bounded) for the
  // host's own shutdown-ack lets the host finish its own clean teardown first; the
  // SIGTERM after the wait is a backstop for whatever the ack timeout didn't cover
  // (or the ack never arriving at all -- crashed/wedged host), unchanged from
  // today's fallback behavior.
  // { intent = 'user' } -- 'restart' sends intent:'restart' (the
  // host acks then lingers) and must NOT SIGTERM the child afterward, since
  // that would kill the very process this feature is trying to preserve across a restart.
  // Default ('user') is byte-identical to the previous behavior.
  async terminate({ intent = 'user' } = {}) {
    if (this.closed) return;
    // A POOLED host's per-session {type:'shutdown', sessionId} message hits
    // the pool worker's unconditional (intent-blind) shutdownSession(sessionId)
    // path -- it tears this one PTY down regardless of what `intent` says. Under
    // restart intent this per-host terminate() must therefore send NOTHING and
    // leave this session alone entirely; the pool-wide {type:'shutdown-all',
    // intent:'restart'} that terminateAll() sends once for the whole pool is what
    // correctly puts every pooled session into linger together.
    if (this._pooled && intent === 'restart') return;
    const ackPromise = this._pooled ? null : new Promise((resolve) => {
      this._events.once('shutdown-ack', resolve);
    });
    // Explicit now -- today's real-kill behavior, unchanged.
    this._post({ type: 'shutdown', sessionId: this.sessionId, intent });
    if (!this._pooled) {
      await Promise.race([ackPromise, _sleep(TERMINATE_ACK_TIMEOUT_MS)]);
      if (intent !== 'restart') {
        try { this._child?.kill('SIGTERM'); } catch {}
      }
    }
  }
}

class HeadlessTerminalRouter extends EventEmitter {
  constructor(options = {}) {
    super();
    if (!options.legacyWorker) throw new Error('HeadlessTerminalRouter requires legacyWorker');
    if (!options.sessionHostManager) throw new Error('HeadlessTerminalRouter requires sessionHostManager');
    this.legacyWorker = options.legacyWorker;
    this.sessionHostManager = options.sessionHostManager;
    this._legacyStatus = null;
    this._legacyStatusAt = 0;
    this._statusProbeError = '';
    this._statusSequence = 0;
    this._statusWaiters = new Map();
    this._statusRefreshPromise = null;
    this._statusRefreshMs = Math.max(10, Number(
      options.statusRefreshMs ?? process.env.CTM_HEADLESS_STATUS_REFRESH_MS,
    ) || 5_000);
    this.legacyWorker.on('message', (msg) => {
      if (msg?.type === 'headless-status') {
        this._legacyStatus = msg.stats && typeof msg.stats === 'object' ? msg.stats : null;
        this._legacyStatusAt = Date.now();
        this._statusProbeError = '';
        const waiter = this._statusWaiters.get(String(msg.requestId || ''));
        if (waiter) {
          this._statusWaiters.delete(String(msg.requestId || ''));
          clearTimeout(waiter.timer);
          waiter.resolve(this.getStatus());
        }
        this.emit('status', this.getStatus());
        return;
      }
      if (msg?.type === 'worker-error') this._scheduleStatusRefresh();
      // The legacy worker transport is a third arrival path into the same 'message'
      // event the two hosted ones feed -- stamp it here so a frame's `_mainArrivedAt` means the
      // same thing regardless of which transport delivered it.
      this.emit('message', _stampMainArrival(msg));
    });
    this.legacyWorker.on('error', (err) => this.emit('error', err));
    this.sessionHostManager.on('headless-message', (msg) => this.emit('message', msg));
    this.sessionHostManager.on('host-error', ({ sessionId, error }) => this.emit('host-error', { sessionId, error }));
    this._statusRefreshTimer = setInterval(() => this._scheduleStatusRefresh(), this._statusRefreshMs);
    this._statusRefreshTimer.unref?.();
  }
  postMessage(message) {
    if (message?.sessionId && this.sessionHostManager.postHeadlessMessage(message)) {
      if (message.type === 'keyframe-req') {
        this.emit('message', {
          type: 'keyframe-route-status', sessionId: String(message.sessionId || ''), clientId: String(message.clientId || ''),
          socketGeneration: Number(message.socketGeneration || 0), requestToken: String(message.requestToken || '').slice(0, 128), route: 'hosted',
        });
      }
      return true;
    }
    const ownsHostedLineage = message?.sessionId && (
      (typeof this.sessionHostManager.ownsLineage === 'function'
        && this.sessionHostManager.ownsLineage(message.sessionId))
      || this.sessionHostManager._poolLineage?.has(message.sessionId)
    );
    if (ownsHostedLineage) {
      this._emitHostedRouteMissing(message);
      return false;
    }
    this.legacyWorker.postMessage(message);
    if (message?.type === 'keyframe-req') {
      this.emit('message', {
        type: 'keyframe-route-status', sessionId: String(message.sessionId || ''), clientId: String(message.clientId || ''),
        socketGeneration: Number(message.socketGeneration || 0), requestToken: String(message.requestToken || '').slice(0, 128), route: 'legacy',
      });
    }
    return true;
  }
  _emitHostedRouteMissing(message) {
    for (const reply of headlessMissingReplies(message)) this.emit('message', reply);
  }
  refreshStatus(timeoutMs = 500) {
    const requestId = `headless-status-${Date.now()}-${++this._statusSequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._statusWaiters.delete(requestId);
        reject(new Error('legacy headless status request timed out'));
      }, Math.max(1, Number(timeoutMs) || 500));
      timer.unref?.();
      this._statusWaiters.set(requestId, { resolve, reject, timer });
      try {
        this.legacyWorker.postMessage({ type: 'get-status', requestId });
      } catch (error) {
        clearTimeout(timer);
        this._statusWaiters.delete(requestId);
        reject(error);
      }
    });
  }
  _scheduleStatusRefresh() {
    if (this._statusRefreshPromise) return;
    this._statusRefreshPromise = this.refreshStatus()
      .catch((error) => {
        this._statusProbeError = String(error?.message || error || 'headless status refresh failed').slice(0, 160);
        this.emit('status', this.getStatus());
      })
      .finally(() => {
        this._statusRefreshPromise = null;
      });
  }
  getStatus() {
    return {
      legacy: this._legacyStatus,
      updated_at: this._legacyStatusAt,
      ...(this._statusProbeError ? { probe_error: this._statusProbeError } : {}),
    };
  }
  // { intent = 'user' } threaded straight through to
  // sessionHostManager.terminateAll({ intent }) -- see that method for the
  // restart-vs-user behavior split. Default is byte-identical to the previous behavior.
  async terminate({ intent = 'user' } = {}) {
    clearInterval(this._statusRefreshTimer);
    this._statusRefreshTimer = null;
    for (const waiter of this._statusWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('headless terminal router terminated'));
    }
    this._statusWaiters.clear();
    // terminateAll() now actually waits (bounded) for each host's/pool's own
    // ack before force-signaling it -- awaiting it here is what lets that bound do
    // anything; a fire-and-forget call would race it exactly like before.
    await this.sessionHostManager.terminateAll({ intent });
    return this.legacyWorker.terminate();
  }
}

module.exports = { HostedPtyAdapter, HeadlessTerminalRouter };
