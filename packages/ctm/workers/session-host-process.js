'use strict';

// Per-session PTY host process. This owns node-pty for exactly one CTM
// terminal session and embeds the shared headless terminal service for the same
// session. The primary CTM process stays as the control plane; this process owns
// the native PTY resource so node-pty never crosses worker_threads boundaries.

process.env.CTM_PROCESS_ROLE = process.env.CTM_PROCESS_ROLE || 'ctm-session-host';

const net = require('net');
const pty = require('../lib/pty-exit-drain').withPtyExitDrain(require('node-pty')); // Drain unread output before node-pty's exit destroy
const { bindHeadlessTerminalService } = require('../lib/headless-term-service');
const { createHostedMirrorFeedCoalescer } = require('../lib/mirror-feed-sanitize');
const { formatWorkerTerminalOutput, flushWorkerTerminalOutput, isWorkerDisplaySession, workerAgentOf } = require('../lib/worker-terminal-output');
const { createHostOutputBatcher } = require('../lib/session-host-output-batch');
const { createHostThreadpoolMonitor } = require('../lib/host-threadpool-monitor');
const { createPtyInputWriter } = require('../lib/pty-input-writer'); const { createPreAttachInputQueue, handleHostInputFrame } = require('../lib/session-host-preattach-input');
const { armSessionLoginTripwire } = require('../lib/login-tripwire');
const { startHostControlServer } = require('./secure-control-listener');
const { getDataDir } = require('../lib/data-dir'); const { waitForLaunchCommand } = require('../lib/agent-cli-update-wait');
const {
  CONTROL_CONNECTION_ROLE,
  controlConnectionRole,
  encodeFrame,
  createFrameDecoder,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION, FLOOR_VERSION,
} = require('../lib/host-control-protocol');
const { createHandoff, handoffManifestFromArgv, modelProcessGenerationFromEnv, modelProcessGenerationMetadata, modelStorageRootsFromEnv, modelStorageRootsMetadata, launchEnvironmentMetadata } = require('../lib/host-handoff'); const { modelExecutionRecipeFromEnv, modelExecutionRecipeMetadata } = require('../lib/model-execution-recipe-metadata'); const { createProbeFrameHold } = require('../lib/probe-frame-hold');
const { computeClosure } = require('../lib/host-closure-hash'), { createScrollbackSnapshotStore } = require('../lib/scrollback-snapshot-store'); const { windowsPtyMetadata } = require('@memda/shared/platform/shell.js'); const { ptyLaunchArgs } = require('../lib/pty-launch-log'); const { killPty, onShutdownRequest, supportsGracefulSignal } = require('@memda/shared/platform/process-tree.js'); // hoisted: loaded set frozen at startup
let sessionId = '';
let ptyProcess = null;
let ptyClosed = false;
// The event-loop writer for
// this session's PTY -- see lib/pty-input-writer.js and session-host-pool-process.js's
// twin wiring. Created once ptyProcess.fd exists, disposed on finishHostProcess.
let inputWriter = null;
let loginBlocked = null; // Set on a login trip; 'input' is then dropped
let postExitShutdownTimer = null;
let exitFinalizeTimer = null;
let signalTeardownCeiling = null; // The stop-signal hang ceiling, cleared by finishHostProcess
let finishHostPromise = null;
let shutdownAckRequested = false;
let suppressPtyHeadlessUntilInput = false;
let suppressedPtyHeadlessBytes = 0;
let sessionCmd = '';
let sessionCols = 0;
let sessionRows = 0;
let preStartGrid = null; // Latest `resize` committed for a session this host has not started yet; the two transports can deliver frames out of order, so it must survive until `startSession` runs
let sessionSeq = 0; // Monotonic data counter, socket-protocol-only (see buildSessionsState)
let workerDisplayContext = null;
let sessionMeta = {}; // cwd/name/outputEpoch, recorded for the handoff manifest
let exitSource = '';
const POST_EXIT_HEADLESS_TTL_MS = 60000;
const POST_EXIT_PTY_DRAIN_MS = 50;
const preAttachInput = createPreAttachInputQueue({ sendFailedAck: (ack) => send(ack) }); let startBegun = false; // 'input' frames arriving between 'start' and its writer are held here (drained in attachSessionProcess; lib/session-host-preattach-input.js)
const HOST_OUTPUT_BATCH_ENABLED = process.env.CTM_HOST_OUTPUT_BATCH !== '0';
const MIRROR_CONTROL_FLUSH_GUARD_ENABLED = process.env.CTM_MIRROR_CONTROL_FLUSH_GUARD !== '0';

// Control socket path: fork-time bootstrap set by lib/session-host-manager.js (not a feature flag). IPC stays as the bootstrap
// transport; the manager stops SENDING over it once hello succeeds (see send()).
let activeControlConn = null;
const CONTROL_SOCKET_PATH = process.env.CTM_HOST_CONTROL_SOCKET || '';
// Scrollback-snapshot dir (manager-threaded at fork); used only at linger-TTL expiry.
const HOST_SNAPSHOT_DIR = process.env.CTM_HOST_SNAPSHOT_DIR || '';

// Losing ALL control connections (IPC + sockets) enters a bounded linger (the PTY keeps running) instead of dying; a fresh
// hello or TTL expiry ends it. Explicit user-intent shutdown (a MESSAGE) still tears down immediately.
const HOST_LINGER_MS = 15 * 60_000;
const HOST_LINGER_EXPIRED_EXIT_CODE = 89;
let ipcConnected = true;
let lingering = false;
let lingerTimer = null;

const HOST_CLOSURE = computeClosure(); // content hash of every loaded file (restart/resume)
function writeFrame(conn, obj) {
  if (!conn || conn.destroyed) return;
  try { conn.write(encodeFrame(obj)); } catch { /* expected: connection may already be gone */ }
}

function sendNow(msg, callback) {
  // `process.send` stays a function after the channel closes and can throw asynchronously; `process.connected` is the real guard.
  if (typeof process.send !== 'function' || !process.connected) {
    if (typeof callback === 'function') callback();
  } else {
    try { process.send(msg, callback); }
    catch { if (typeof callback === 'function') callback(); }
  }
  // Mirror the same broadcast to the most recent hello'd socket connection (additive).
  if (activeControlConn && !activeControlConn.destroyed) writeFrame(activeControlConn, msg);
}

// Probe: a handoff successor holds its probe frames until the first controller's `state` reply (lib/probe-frame-hold.js).
const probeHold = createProbeFrameHold({ active: !!handoffManifestFromArgv(), sendNow });
function send(msg, callback) { if (probeHold.hold(msg)) { if (typeof callback === 'function') callback(); return; } sendNow(msg, callback); }

const hostOutputBatcher = createHostOutputBatcher((data) => {
  sessionSeq += 1;
  send({ type: 'data', sessionId, data });
}, {
  maxDelayMs: Number(process.env.CTM_HOST_OUTPUT_BATCH_MS) || 8,
  maxBytes: Number(process.env.CTM_HOST_OUTPUT_BATCH_BYTES) || 16 * 1024,
});

let _snapshotReqSeq = 0;
const _pendingSnapshotRequests = new Map(); // requestId -> resolve

const headless = bindHeadlessTerminalService({
  postMessage: (message) => {
    // Intercept our OWN internally-issued serialize requests (see
    // requestSerializeForSocket) by requestId before forwarding -- the
    // forward below is unchanged, so any real external caller (server.js
    // over IPC) still gets its reply exactly as before.
    if (message && message.type === 'serialized' && _pendingSnapshotRequests.has(message.requestId)) {
      const finish = _pendingSnapshotRequests.get(message.requestId);
      finish({ data: message.data, cols: message.cols, rows: message.rows, mouse: message.mouse });
    }
    if (message && message.type === 'mirror-status-result' && _pendingSnapshotRequests.has(message.requestId)) {
      _pendingSnapshotRequests.get(message.requestId)(message.mirror || null); // handoff probe: restored mirror modes
    }
    send({ type: 'headless-message', sessionId: message.sessionId || sessionId, message });
  },
});

const mirrorFeed = createHostedMirrorFeedCoalescer({
  cmd: () => sessionCmd,
  protectIncompleteOnFlush: MIRROR_CONTROL_FLUSH_GUARD_ENABLED,
  // Carry the coalescer's own
  // receipt time (first byte of a held batch, now() for the immediate path) on the op, so
  // lib/headless-term-service.js can stamp 'host-pty-data' at it. An older caller that passes no
  // meta simply yields `undefined`, and the service then stamps nothing.
  deliver: (data, meta) => {
    if (!data) return;
    Promise.resolve(headless.handleMessage({
      type: 'feed', sessionId, data, hostReceivedAt: meta && meta.receivedAt,
    })).catch((err) => hostError(err, { code: 'headless_feed_failed' }));
  },
});

function hostError(message, details = {}, callback) {
  send({
    type: 'host-error',
    sessionId,
    message: message && message.message ? message.message : String(message || 'session host error'),
    ...details,
  }, callback);
}

function schedulePostExitShutdown() {
  if (postExitShutdownTimer) return;
  postExitShutdownTimer = setTimeout(() => {
    // headless.close() is now async (flush-tail + pending-archive-flush for any
    // entry still resident -- this timer path is exactly the "destroy never arrived"
    // case that needs it). Wait for it so the flush actually lands before exit; never
    // block exit on a hung close(), so this is not additionally bounded beyond
    // whatever close() itself does internally.
    finishHostProcess();
  }, POST_EXIT_HEADLESS_TTL_MS);
  postExitShutdownTimer.unref?.();
}

function finishHostProcess({ acknowledgeShutdown = false, exitCode = 0 } = {}) {
  if (acknowledgeShutdown) shutdownAckRequested = true;
  if (finishHostPromise) return finishHostPromise;
  preAttachInput.fail('session_closed'); // The process is going away -- nothing the pre-attach queue holds may be lost
  if (exitFinalizeTimer) {
    clearTimeout(exitFinalizeTimer);
    exitFinalizeTimer = null;
  }
  if (postExitShutdownTimer) {
    clearTimeout(postExitShutdownTimer);
    postExitShutdownTimer = null;
  }
  try { inputWriter?.dispose(); } catch { /* expected: dispose() is best-effort teardown; a throw here must never block process exit */ }
  finishHostPromise = (async () => {
    try {
      await headless.close();
    } catch {
      /* expected: close() is best-effort and normally resolves; process teardown
         must still finish if an unexpected synchronous or async failure escapes */
    }
    if (shutdownAckRequested) {
      await new Promise((resolve) => send({ type: 'shutdown-ack', sessionId }, resolve));
    }
    // A stop-signal finish retires its hang ceiling and SIGKILLs the PTY group before exiting
    // (a HUP-ignoring grandchild must not outlive the host).
    if (signalTeardownCeiling) { clearTimeout(signalTeardownCeiling); signalPtyGroup('SIGKILL'); }
    process.exit(exitCode);
  })();
  return finishHostPromise;
}
function handleHeadlessMessage(message) {
  const payload = message || {};
  if (payload.type === 'release-pty-headless-feed') {
    suppressPtyHeadlessUntilInput = false;
    return;
  }
  mirrorFeed.flush({ force: payload.type === 'destroy' });
  try {
    Promise.resolve(headless.handleMessage(payload))
      .catch((err) => hostError(err, { code: 'headless_message_failed' }));
  } catch (err) {
    hostError(err, { code: 'headless_message_failed' });
  }
  if (ptyClosed && payload.type === 'destroy') {
    finishHostProcess();
  }
}

// Post-spawn wiring shared by a fresh pty.spawn and a HandedOffPty inherited from a previous host.
function attachSessionProcess(proc) {
  ptyProcess = proc;
  inputWriter = createPtyInputWriter({
    pty: proc,
    onOutcome: ({ inputSeq, bytes, outcome, code, ms, inputEpoch }) => {
      send({ type: 'input-ack', sessionId, inputSeq, bytes, outcome, ...(code ? { code } : {}), ...(inputEpoch ? { inputEpoch } : {}), ms });
    },
  });
  proc.onData((data) => {
    const text = String(data || '');
    const displayText = workerDisplayContext ? formatWorkerTerminalOutput(workerDisplayContext, text) : text;
    if (suppressPtyHeadlessUntilInput) {
      suppressedPtyHeadlessBytes += text.length;
    } else if (displayText) {
      // Strip ESC[3J for non-Codex agents BEFORE the mirror (the client still receives the RAW bytes below).
      mirrorFeed.feed(displayText);
    }
    if (HOST_OUTPUT_BATCH_ENABLED) {
      hostOutputBatcher.feed(text);
    } else {
      sessionSeq += 1;
      send({ type: 'data', sessionId, data: text });
    }
  });
  proc.onExit(({ exitCode, signal, exitSource: src }) => {
    ptyClosed = true;
    if (src) exitSource = src;
    // The final onData chunk can land just after onExit: let it enter the coalescer before the forced mirror flush.
    exitFinalizeTimer = setTimeout(() => {
      exitFinalizeTimer = null;
      const finalDisplayText = workerDisplayContext ? flushWorkerTerminalOutput(workerDisplayContext) : '';
      if (finalDisplayText && !suppressPtyHeadlessUntilInput) mirrorFeed.feed(finalDisplayText);
      mirrorFeed.flush({ force: true });
      hostOutputBatcher.flush();
      send({ type: 'exit', sessionId, exitCode, signal, ...(src ? { exitSource: src } : {}) });
      // Keep the headless terminal alive: the parent still needs one final serialize before it sends destroy.
      if (shutdownAckRequested) finishHostProcess({ acknowledgeShutdown: true });
      else schedulePostExitShutdown();
    }, POST_EXIT_PTY_DRAIN_MS);
  });
  preAttachInput.drain(inputWriter); // The writer exists -- flush held frames in arrival order (synchronous, so no later frame interleaves)
}
async function startSession(msg) {
  if (ptyProcess) return;
  startBegun = true; sessionId = String(msg.sessionId || ''); // From here to attachSessionProcess an 'input' frame is held, never dropped
  sessionCmd = String(msg.cmd || '');
  const cols = Number(msg.cols || 120) || 120;
  const rows = Number(msg.rows || 30) || 30;
  const committed = preStartGrid && preStartGrid.sessionId === sessionId ? preStartGrid : null; preStartGrid = null;
  sessionCols = committed ? committed.cols : cols; sessionRows = committed ? committed.rows : rows; // A `resize` already committed for this session is the LATEST committed grid -- the start frame's creation grid must not overwrite it (frames can arrive out of order)
  sessionMeta = { cwd: msg.cwd || '', name: msg.name || '', outputEpoch: String(msg.outputEpoch || ''), ...modelProcessGenerationMetadata(modelProcessGenerationFromEnv(msg.env)), modelStorageRoots: modelStorageRootsFromEnv(msg.env), launchEnvironment: msg.launchEnvironment };
  workerDisplayContext = isWorkerDisplaySession({ env: msg.env }) ? { agentRole: 'worker', _workerAgent: workerAgentOf({ env: msg.env }), cwd: msg.cwd || '' } : null;
  try {
    const createMessage = { type: 'create', sessionId, cols: sessionCols, rows: sessionRows, outputEpoch: String(msg.outputEpoch || '') }; // The mirror is born at the same committed grid
    await Promise.resolve(headless.handleMessage(createMessage));
    const initialHeadlessData = typeof msg.initialHeadlessData === 'string' ? msg.initialHeadlessData : '';
    if (initialHeadlessData) {
      // Not awaited: a multi-MB seed's sync xterm parse would hold pty.spawn() behind it; order still holds (per-session op queue).
      Promise.resolve(headless.handleMessage({ type: 'feed', sessionId, data: initialHeadlessData, seed: true, seedAligned: msg.initialHeadlessSeed?.aligned === true, forwardDriftSeamRow: msg.initialHeadlessSeed?.seamRow }))
        .catch((err) => hostError(err, { code: 'headless_seed_feed_failed' }));
    }
    suppressPtyHeadlessUntilInput = !!msg.suppressPtyHeadlessUntilInput;
    const childEnv = msg.env || process.env;
    const recipe = modelExecutionRecipeFromEnv(childEnv);
    sessionMeta.modelExecutionRecipe = recipe && recipe.ctmSessionId === sessionId && recipe.processGeneration === sessionMeta.modelProcessGeneration ? recipe : undefined;
    const ready = await waitForLaunchCommand(msg.cmd, childEnv); if (!ready.ok) throw new Error(ready.detail); // a missing CLI (auto-update symlink window) exec-fails silently (exit 1, no transcript): resolve first
    const proc = pty.spawn(msg.cmd, ptyLaunchArgs(msg, { platform: process.platform }), { // Spawn at the LATEST committed grid — a resize handled during the awaits above wins over the create frame.
      name: msg.name || 'xterm-256color',
      cols: sessionCols || cols,
      rows: sessionRows || rows,
      cwd: msg.cwd || process.cwd(),
      env: childEnv,
    });
    attachSessionProcess(proc);
    // Fresh spawns only; a no-op unless msg.env came from buildSandboxCliEnv.
    armSessionLoginTripwire({ proc, env: childEnv, onBlocked: (record) => { loginBlocked = record; send({ type: 'host-diagnostic', sessionId, event: 'login-attempt-blocked', details: { id: record.id, excerpt: record.excerpt } }); } });
    send({ type: 'started', sessionId, pid: proc.pid, cols: sessionCols || cols, rows: sessionRows || rows, ...modelProcessGenerationMetadata(sessionMeta.modelProcessGeneration), ...modelStorageRootsMetadata(sessionMeta.modelStorageRoots), ...modelExecutionRecipeMetadata(sessionMeta.modelExecutionRecipe), ...launchEnvironmentMetadata(sessionMeta.launchEnvironment), ...windowsPtyMetadata() });
  } catch (err) {
    preAttachInput.fail('spawn_failed'); hostError(err, { code: 'spawn_failed' }); // The start never produced a writer -- answer every frame it held
    send({ type: 'exit', sessionId, exitCode: 1, signal: null, spawnFailed: true });
    finishHostProcess({ exitCode: 1 });
  }
}
// Sessions[] entry for the socket 'hello' -> 'state' reply -- this
// host is dedicated, so at most one entry.
function buildSessionsState() {
  if (!sessionId) return [];
  return [{
    sessionId,
    pid: ptyProcess ? ptyProcess.pid : 0,
    cols: sessionCols,
    rows: sessionRows,
    seq: sessionSeq,
    phase: ptyClosed ? 'exited' : 'running',
    headlessReady: headless.hasTerminal(sessionId),
    ...modelProcessGenerationMetadata(sessionMeta.modelProcessGeneration),
    ...modelStorageRootsMetadata(sessionMeta.modelStorageRoots),
    ...modelExecutionRecipeMetadata(sessionMeta.modelExecutionRecipe), ...launchEnvironmentMetadata(sessionMeta.launchEnvironment),
    ...(exitSource ? { exitSource } : {}),
  }];
}

// Reuse the existing headless 'serialize' op; its reply still flows out via send(), and also resolves this promise.
function requestSerializeForSocket(_sessionId, op = 'serialize') {
  return new Promise((resolve) => {
    const requestId = `ctrl-snap-${sessionId}-${++_snapshotReqSeq}`;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      _pendingSnapshotRequests.delete(requestId);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 2000);
    timer.unref?.();
    _pendingSnapshotRequests.set(requestId, finish);
    Promise.resolve(headless.handleMessage({ type: op, sessionId, requestId }))
      .catch(() => finish(null));
  });
}

const handoff = createHandoff({
  hostId: `host-${process.pid}`, workerPath: __filename, controlSocketPath: CONTROL_SOCKET_PATH,
  listSessions: () => (ptyProcess ? [{ sessionId, ptyProcess, ptyClosed, cols: sessionCols, rows: sessionRows, seq: sessionSeq, cmd: sessionCmd, ...sessionMeta, workerDisplayContext, suppressPtyHeadlessUntilInput, mirrorFeed }] : []),
  serialize: requestSerializeForSocket, mirrorStatus: (sid) => requestSerializeForSocket(sid, 'mirror-status'), headless, send, log: (l) => console.log(l),
});
// A successor host rebuilds its (single) session from the manifest BEFORE its control socket listens.
const handoffRestored = !handoffManifestFromArgv() ? Promise.resolve() : handoff.restore(handoffManifestFromArgv(), {
  adopt: (e, proc) => {
    if (ptyProcess) throw new Error('a dedicated host holds exactly one session');
    sessionId = e.sessionId; sessionCmd = e.cmd || ''; sessionCols = e.cols; sessionRows = e.rows; sessionSeq = e.seq || 0;
    sessionMeta = { cwd: e.cwd || '', name: e.name || '', outputEpoch: e.outputEpoch || '', ...modelProcessGenerationMetadata(e.modelProcessGeneration), ...modelStorageRootsMetadata(e.modelStorageRoots), ...modelExecutionRecipeMetadata(e.modelExecutionRecipe, { sessionId: e.sessionId, processGeneration: e.modelProcessGeneration }), launchEnvironment: e.launchEnvironment };
    workerDisplayContext = e.workerDisplayContext || null; suppressPtyHeadlessUntilInput = !!e.suppressPtyHeadlessUntilInput;
    attachSessionProcess(proc);
  },
  markInvalid: (e) => { if (!sessionId) { sessionId = e.sessionId; ptyClosed = true; exitSource = 'handoff-invalid'; schedulePostExitShutdown(); } },
}).then(() => { ipcConnected = false; enterLinger(); /* no IPC channel: linger until a controller dials */ })
  .catch((err) => { console.error(`[handoff] restore failed: ${err && err.stack}`); process.exit(1); });

// Reuse the real scrollback-snapshot-store (best-effort: any failure resolves false and the caller still exits).
let _snapshotStore = null;
function _getSnapshotStore() {
  if (!HOST_SNAPSHOT_DIR) return null;
  if (!_snapshotStore) {
    _snapshotStore = createScrollbackSnapshotStore({ dir: HOST_SNAPSHOT_DIR });
  }
  return _snapshotStore;
}

async function snapshotSessionForLinger() {
  const store = _getSnapshotStore();
  if (!store || !sessionId) return false;
  let result;
  try {
    result = await requestSerializeForSocket();
  } catch {
    return false;
  }
  if (!result || typeof result.data !== 'string') return false;
  return store.writeAsync(sessionId, {
    data: result.data,
    cols: Number(result.cols) || 0,
    rows: Number(result.rows) || 0,
    ts: Date.now(),
  });
}

// TTL expiry -- snapshot the session (if there is a live PTY) and exit.
// Always exits even if the snapshot write throws.
async function onLingerExpire() {
  lingering = false;
  lingerTimer = null;
  try {
    if (ptyProcess && !ptyClosed) {
      try { await snapshotSessionForLinger(); } catch { /* expected: best-effort snapshot, must not block exit */ }
    }
  } finally {
    process.exit(HOST_LINGER_EXPIRED_EXIT_CODE);
  }
}

function enterLinger({ lingerMs = HOST_LINGER_MS } = {}) {
  if (lingering) return;
  lingering = true;
  if (lingerTimer) clearTimeout(lingerTimer);
  lingerTimer = setTimeout(() => {
    onLingerExpire().catch(() => process.exit(HOST_LINGER_EXPIRED_EXIT_CODE));
  }, Math.max(0, Number(lingerMs) || HOST_LINGER_MS));
}

function cancelLinger() {
  if (!lingering) return;
  lingering = false;
  if (lingerTimer) {
    clearTimeout(lingerTimer);
    lingerTimer = null;
  }
}

// Called on IPC disconnect AND on the active socket connection closing --
// only actually enters linger once BOTH transports have nothing live.
function checkControlLoss() {
  if (lingering) return;
  if (ipcConnected) return;
  if (activeControlConn && !activeControlConn.destroyed) return;
  enterLinger();
}

async function handleHello(msg, ctx) {
  const role = controlConnectionRole(msg);
  if (role === CONTROL_CONNECTION_ROLE.CONTROLLER) {
    activeControlConn = ctx.conn || null;
    // A fresh controller hello is a new control connection -- cancel any pending linger.
    cancelLinger();
    handoff.resumeRestored(); // A successor starts reading its inherited PTY only once a controller is attached
  }
  // protocolVersion is echoed unconditionally -- the dialer (manager or
  // probeHostAlive) is what decides whether it matches; this worker doesn't
  // validate the hello's own protocolVersion.
  ctx.reply({ type: 'state', protocolVersion: PROTOCOL_VERSION, floorVersion: FLOOR_VERSION, closureHash: HOST_CLOSURE.closureHash, closureFiles: HOST_CLOSURE.closureFiles, sessions: buildSessionsState() });
  if (role === CONTROL_CONNECTION_ROLE.CONTROLLER) probeHold.release(); // probe: held frames go out AFTER `state` (the dial ignores earlier frames)
  if (role === CONTROL_CONNECTION_ROLE.PROBE) return;
  if (!sessionId) return;
  const result = await requestSerializeForSocket();
  if (!result) return;
  ctx.reply({
    type: 'snapshot',
    sessionId,
    data: result.data,
    seq: sessionSeq,
    cols: Number(result.cols) || sessionCols,
    rows: Number(result.rows) || sessionRows,
  });
}

// Single dispatch point for both transports (ctx is null on the IPC path).
function handleControlMessage(msg, ctx) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'hello') {
    if (ctx) handleHello(msg, ctx).catch((err) => hostError(err, { code: 'control_hello_failed' }));
    return;
  }
  if (handoff.intercept(msg, ctx ? ctx.reply : send)) return;
  handleMessage(msg);
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
    case 'start':
      Promise.resolve(startSession(msg)).catch((err) => {
        preAttachInput.fail('spawn_failed'); hostError(err, { code: 'spawn_failed' }); // Nothing held may be lost to the exit
        send({ type: 'exit', sessionId, exitCode: 1, signal: null, spawnFailed: true });
        finishHostProcess({ exitCode: 1 });
      });
      break;
    case 'input':
      suppressPtyHeadlessUntilInput = false;
      // Input goes through inputWriter (ptyProcess.fd, off the libuv threadpool), never ptyProcess.write(); a login trip refuses it HERE; a pre-writer frame is held on preAttachInput (drained in attachSessionProcess), a frame with no start to wait for is refused -- never dropped.
      handleHostInputFrame({ queue: preAttachInput, writer: inputWriter, ptyClosed: !!ptyClosed, loginBlocked, startBegun, hasProcess: !!ptyProcess }, { sessionId: String(msg.sessionId || sessionId), data: msg.data, inputSeq: Number(msg.inputSeq) || 0, inputEpoch: msg.inputEpoch }, (ack) => send(ack));
      break;
    case 'destroy':
      // Dedicated-host parity with the pool's 'destroy' handling.
      if (ptyProcess && !ptyClosed) {
        try { killPty(ptyProcess); } catch { /* expected: the pty may already be dead/gone by the time destroy runs */ }
        try { ptyProcess.destroy?.(); } catch { /* expected: destroy() best-effort teardown of node-pty's own streams; never fatal */ }
      }
      finishHostProcess({ acknowledgeShutdown: true });
      break;
    case 'resize': {
      const cols = Number(msg.cols || 0);
      const rows = Number(msg.rows || 0);
      if (cols > 0 && rows > 0) {
        if (!sessionId && msg.sessionId) preStartGrid = { sessionId: String(msg.sessionId), cols, rows }; // No session started yet -> this frame is a grid committed for the forthcoming session, so `startSession` spawns at it rather than at the start frame's creation grid
        sessionCols = cols; sessionRows = rows;
        if (ptyProcess && !ptyClosed) ptyProcess.resize(cols, rows);
        // Resize the embedded headless MIRROR too — not just the PTY. Option B frames carry the mirror's
        // dims, and the client DROPS every frame whose dims don't match its viewport (the dims-reassert
        // self-heal) until they converge. Without this, the mirror stays at its stale resumed size forever,
        // so a client at a different size never renders any frame (frozen viewport, composer never shown).
        Promise.resolve(headless.handleMessage({ type: 'resize', sessionId, cols, rows }))
          .catch((err) => hostError(err, { code: 'headless_resize_failed' }));
      }
      break;
    }
    case 'pause':
      hostOutputBatcher.flush();
      if (ptyProcess && !ptyClosed) {
        try { ptyProcess.pause(); } catch {}
      }
      break;
    case 'resume':
      if (ptyProcess && !ptyClosed) {
        try { ptyProcess.resume(); } catch {}
      }
      break;
    case 'kill':
      // The manager's win32 stop path. A signal argument throws there, so the stop goes through
      // the seam; POSIX keeps node-pty's own leader-only kill, unchanged.
      if (!ptyProcess || ptyClosed) finishHostProcess();
      else if (supportsGracefulSignal()) ptyProcess.kill(msg.signal || undefined);
      else killPty(ptyProcess);
      break;
    case 'headless':
      handleHeadlessMessage(msg.message || {});
      break;
    case 'shutdown-session': // floor frame: ack, then the user-intent path (falls through)
      send({ type: 'shutdown-session-ack', sessionId });
    case 'shutdown': {
      const intent = msg.type === 'shutdown-session' ? 'user' : (msg.intent || 'user');
      if (intent === 'restart') {
        // Ack FIRST so the caller's bounded wait resolves, then linger immediately.
        send({ type: 'shutdown-ack', sessionId });
        enterLinger({ lingerMs: Number.isFinite(Number(msg.lingerMs)) ? Number(msg.lingerMs) : HOST_LINGER_MS });
        break;
      }
      shutdownAckRequested = true;
      if (ptyProcess && !ptyClosed) {
        try {
          // Let onExit drain the final PTY data into the mirror before close()
          // flushes the mirror tail and acknowledges the parent.
          ptyProcess.kill();
        } catch {
          finishHostProcess({ acknowledgeShutdown: true });
        }
      } else {
        finishHostProcess({ acknowledgeShutdown: true });
      }
      break;
    }
  }
}

process.on('message', (msg) => handleControlMessage(msg, null));
// Losing the IPC channel is no longer suicide -- it enters a bounded linger
// (see checkControlLoss/enterLinger) UNLESS a live socket control connection has
// already taken over (the control flip once a caller dials the socket and hellos).
process.on('disconnect', () => {
  ipcConnected = false;
  checkControlLoss();
});
// The pool's stop contract for a dedicated host -- a
// stop signal takes the PTY's process GROUP down with this host (ptyProcess.kill() signals only
// the leader). The IPC `disconnect` linger stays (primary restarts depend on it).
const PTY_SIGNAL_TEARDOWN_CEILING_MS = 2000; // hang ceiling for finishHostProcess(), not a latency expectation
let signalShutdownStarted = false;
function signalPtyGroup(signal) {
  // Through the seam (win32: pty.kill(); POSIX: the old body -- group signal, report, leader pid).
  if (!ptyProcess || (supportsGracefulSignal() && !ptyProcess.pid)) return false;
  return killPty(ptyProcess, { signal, report: (error) => process.stderr.write(`[host] ${signal} to pty group ${ptyProcess.pid} failed (${error?.code || error}); signalling the leader pid\n`) });
}
function shutdownOnSignal() {
  if (signalShutdownStarted) return; // re-entry guard
  signalShutdownStarted = true;
  if (!ptyClosed) signalPtyGroup('SIGHUP');
  /* deadline-exempt: a process-lifecycle hang ceiling, not a derived inner budget -- the one ref'd timer is what guarantees this host exits even if the teardown never settles */
  signalTeardownCeiling = setTimeout(() => { signalPtyGroup('SIGKILL'); process.exit(0); }, PTY_SIGNAL_TEARDOWN_CEILING_MS);
  finishHostProcess({ exitCode: 0 }); // exits the process; clears the ceiling and SIGKILLs the group first
}
// Through the seam. win32 never runs another process's signal listener, so the same shutdown
// function is reached by the manager's `platform-shutdown` message; `shutdown`/`shutdown-session` stay the stop path.
onShutdownRequest(shutdownOnSignal, { signals: ['SIGTERM', 'SIGHUP'] });
// process.exit(1) in the
// same turn as a spawn closes the master with node-pty's helper still pre-exec, parking it in
// XNU's carrier wait as a ppid-1 orphan. SIGHUP the open PTY group synchronously first; the exit
// code and the log line are unchanged (for an exec'd child this matches the kernel hang-up at exit).
process.on('uncaughtException', (err) => {
  hostError(err, { code: 'uncaught_exception' });
  if (!ptyClosed) signalPtyGroup('SIGHUP');
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  hostError(err, { code: 'unhandled_rejection' });
  if (!ptyClosed) signalPtyGroup('SIGHUP');
  process.exit(1);
});

// Control endpoint, served alongside IPC. A truncated/oversized/garbage
// frame destroys ONLY that connection (host + PTY survive) -- never throws
// to top level. Multiple connections may be open; only the most recently
// hello'd one is `activeControlConn` and gets live broadcasts (see send()).
// On win32 the endpoint (a named pipe, secret included) is adopted from the manager's
// fork IPC init frame rather than the environment, and its mutual handshake runs before any frame is
// decoded -- see workers/secure-control-listener.js.
const controlServer = net.createServer();
controlServer.on('error', (err) => hostError(err, { code: 'control_socket_error' }));
startHostControlServer(controlServer, CONTROL_SOCKET_PATH, {
  awaitEndpoint: require('../lib/env-flags.js').strFlag('CTM_HOST_CONTROL_ENDPOINT', '') === 'ipc',
  whenReady: handoffRestored,
  onNoEndpoint: () => send({ type: 'ready', closureHash: HOST_CLOSURE.closureHash }),
  onReady: () => send({ type: 'ready', closureHash: HOST_CLOSURE.closureHash }),
  onFailure: (err, stage, done) => hostError(err, { code: stage === 'directory' ? 'control_socket_dir_failed' : 'control_socket_chmod_failed' }, done),
  onConnection: (conn) => {
    const decoder = createFrameDecoder({
      maxFrameBytes: MAX_FRAME_BYTES,
      onFrame: (msg) => {
        try {
          handleControlMessage(msg, { conn, reply: (obj) => writeFrame(conn, obj) });
        } catch (err) {
          hostError(err, { code: 'control_message_failed' });
          try { conn.destroy(); } catch { /* expected: already gone */ }
        }
      },
      onError: () => { try { conn.destroy(); } catch { /* expected: already gone */ } },
    });
    conn.on('data', (chunk) => decoder.push(chunk));
    conn.on('close', () => {
      if (activeControlConn === conn) {
        activeControlConn = null;
        checkControlLoss();
      }
    });
    conn.on('error', () => { try { conn.destroy(); } catch { /* expected: already gone */ } });
  },
});

// Same report-only threadpool monitor as the pooled host (lib/host-threadpool-monitor.js); one session, but the threadpool it shares with the rest of this
// process's fs/dns/zlib calls can wedge the same way.
const _threadpoolMonitor = createHostThreadpoolMonitor({
  rootDir: getDataDir(),
  onFrame: (frame) => send({ type: 'host-threadpool', pid: process.pid, ...frame }),
});
_threadpoolMonitor.start();
