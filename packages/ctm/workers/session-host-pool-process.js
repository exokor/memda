'use strict';

require('@memda/shared/network/external-network-guard').armExternalNetworkGuardFromEnv();

// Pooled PTY host process. The primary CTM process stays as the control plane;
// this child owns node-pty and embedded headless terminal state for many
// sessions. That keeps restart auto-resume from forking one host process per
// restored tab on the primary event loop.

process.env.CTM_PROCESS_ROLE = process.env.CTM_PROCESS_ROLE || 'ctm-session-host-pool';

const net = require('net');
const pty = require('../lib/pty-exit-drain').withPtyExitDrain(require('node-pty')); // Drain unread output before node-pty's exit destroy
const { bindHeadlessTerminalService } = require('../lib/headless-term-service');
const { startHostSelfTruthWatchdog } = require('../lib/host-self-truth-watchdog');
const { createHostThreadpoolMonitor } = require('../lib/host-threadpool-monitor');
const { createPtyInputWriter } = require('../lib/pty-input-writer'); const { createPreAttachInputQueue, handleHostInputFrame } = require('../lib/session-host-preattach-input');
const { armSessionLoginTripwire } = require('../lib/login-tripwire');
const { startHostControlServer } = require('./secure-control-listener');
const { getDataDir } = require('../lib/data-dir');
const { createHostedMirrorFeedCoalescer } = require('../lib/mirror-feed-sanitize');
const { formatWorkerTerminalOutput, flushWorkerTerminalOutput, isWorkerDisplaySession, workerAgentOf } = require('../lib/worker-terminal-output');
const { pooledKillAction } = require('../lib/session-host-exit-policy'); const { qualifiedRecoveryShutdown } = require('../lib/recovery-qualified-shutdown');
const { headlessMissingReplies } = require('../lib/headless-missing-reply'); const { waitForLaunchCommand } = require('../lib/agent-cli-update-wait');
const {
  CONTROL_CONNECTION_ROLE,
  controlConnectionRole,
  encodeFrame,
  createFrameDecoder,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION, FLOOR_VERSION,
} = require('../lib/host-control-protocol');
const { createHandoff, handoffManifestFromArgv, modelProcessGenerationFromEnv, modelProcessGenerationMetadata, modelStorageRootsFromEnv, modelStorageRootsMetadata, launchEnvironmentMetadata } = require('../lib/host-handoff'); const { modelExecutionRecipeFromEnv, modelExecutionRecipeMetadata } = require('../lib/model-execution-recipe-metadata'); const { createProbeFrameHold } = require('../lib/probe-frame-hold');
const { computeClosure } = require('../lib/host-closure-hash'), { createScrollbackSnapshotStore } = require('../lib/scrollback-snapshot-store'); const { windowsPtyMetadata, isPeImage, envValue } = require('@memda/shared/platform/shell.js'); const { ptyLaunchArgs } = require('../lib/pty-launch-log'); const { killPty, onShutdownRequest, supportsGracefulSignal } = require('@memda/shared/platform/process-tree.js'); // hoisted: loaded set frozen at startup

const POST_EXIT_HEADLESS_TTL_MS = 60000;
const POST_EXIT_PTY_DRAIN_MS = 50;
const sessions = new Map();
let preStartGrid = null; // The most recent `resize` for a session this host has not started yet; the two transports can deliver frames out of order, so the committed grid must survive until that session's `startSession` runs

// Control socket path: fork-time bootstrap set by lib/session-host-manager.js (not a feature flag). IPC stays as the bootstrap
// transport; the manager stops SENDING over it once hello succeeds (see send()).
let activeControlConn = null;
const CONTROL_SOCKET_PATH = process.env.CTM_HOST_CONTROL_SOCKET || '';
// Scrollback-snapshot dir (manager-threaded at fork); used only at linger-TTL expiry. Empty = skip the snapshot, still exit 89.
const HOST_SNAPSHOT_DIR = process.env.CTM_HOST_SNAPSHOT_DIR || '';

// Losing ALL control connections (IPC + sockets) enters a bounded linger (PTYs keep running) instead of dying; a fresh hello
// or TTL expiry ends it. Explicit user-intent shutdown (a MESSAGE) still tears down immediately.
const HOST_LINGER_MS = 15 * 60_000;
const HOST_LINGER_EXPIRED_EXIT_CODE = 89;
let ipcConnected = true;
let lingering = false;
let lingerTimer = null;

const HOST_CLOSURE = computeClosure(); // content hash of every loaded file
function writeFrame(conn, obj) {
  if (!conn || conn.destroyed) return;
  try { conn.write(encodeFrame(obj)); } catch { /* expected: connection may already be gone */ }
}

// Empty-pool exit (default ON, '0' disables): exits cleanly after CTM_HOST_POOL_EMPTY_EXIT_MS with zero sessions; the
// manager treats the code as normal and re-forks on the next create.
const EMPTY_EXIT_ENABLED = process.env.CTM_HOST_POOL_EMPTY_EXIT_MS !== '0';
const EMPTY_EXIT_MS = Math.max(10_000, Number(process.env.CTM_HOST_POOL_EMPTY_EXIT_MS) || 5 * 60_000);
// Test-only override of the 60s empty-exit check cadence.
const EMPTY_EXIT_CHECK_MS = Math.max(50, Number(process.env.CTM_HOST_POOL_EMPTY_EXIT_CHECK_MS) || 60_000);
const EMPTY_EXIT_CODE = 88;
let emptySince = Date.now();
let exiting = false;

function sendNow(msg, callback) {
  // `process.send` stays a function after the channel closes and can throw asynchronously; `process.connected` is the real guard.
  if (typeof process.send === 'function' && process.connected) {
    try { process.send(msg, callback); } catch { if (typeof callback === 'function') callback(); }
  } else if (typeof callback === 'function') {
    callback();
  }
  // Mirror the same broadcast to the most recent hello'd socket connection (additive).
  if (activeControlConn && !activeControlConn.destroyed) writeFrame(activeControlConn, msg);
}

// Probe: a handoff successor holds its probe frames until the first controller's `state` reply (lib/probe-frame-hold.js).
const probeHold = createProbeFrameHold({ active: !!handoffManifestFromArgv(), sendNow });
function send(msg, callback) { if (probeHold.hold(msg)) { if (typeof callback === 'function') callback(); return; } sendNow(msg, callback); }

function sendAsync(msg) {
  return new Promise((resolve) => {
    if (typeof process.send !== 'function' || !process.connected) { resolve(); return; }
    try { process.send(msg, () => resolve()); } catch { resolve(); }
  });
}

function noteSessionCountChanged() {
  if (sessions.size === 0) emptySince = Date.now();
}

async function performEmptyExit() {
  if (exiting || sessions.size !== 0) return;
  exiting = true;
  await sendAsync({ type: 'empty-exit', reason: 'idle', emptyForMs: Date.now() - emptySince });
  try { await headless.close(); } catch {}
  setTimeout(() => process.exit(EMPTY_EXIT_CODE), 0);
}

// The cadence tick and the `check-empty-exit` control message (a test seam: run the check now; `emptySince` overrides) share this.
function checkEmptyExit() {
  if (!EMPTY_EXIT_ENABLED || exiting || sessions.size !== 0) return;
  if (Date.now() - emptySince < EMPTY_EXIT_MS) return;
  performEmptyExit().catch((err) => hostError('', err, { code: 'empty_exit_failed' }));
}

if (EMPTY_EXIT_ENABLED) {
  const emptyExitTimer = setInterval(checkEmptyExit, EMPTY_EXIT_CHECK_MS);
  emptyExitTimer.unref?.();
}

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
      _pendingSnapshotRequests.get(message.requestId)(message.mirror || null); // handoff probe: the successor's restored mirror modes
    }
    if (message?.type === 'viewport-text' && _pendingSnapshotRequests.has(message.requestId)) _pendingSnapshotRequests.get(message.requestId)(message);
    send({
      type: 'headless-message',
      sessionId: message.sessionId || '',
      message,
    });
  },
});

function hostError(sessionId, message, details = {}, callback) {
  send({
    type: 'host-error',
    sessionId,
    message: message && message.message ? message.message : String(message || 'session host error'),
    ...details,
  }, callback);
}

async function cleanupSession(sessionId, reason = 'cleanup') {
  const state = getPoolSession(sessionId);
  if (state?.postExitShutdownTimer) {
    clearTimeout(state.postExitShutdownTimer);
    state.postExitShutdownTimer = null;
  }
  if (state?.exitFinalizeTimer) {
    clearTimeout(state.exitFinalizeTimer);
    state.exitFinalizeTimer = null;
  }
  state?.preAttachInput?.fail(reason === 'spawn-failed' ? 'spawn_failed' : 'session_closed'); // Answer frames held before the writer existed
  try { state?.mirrorFeed?.flush?.(); } catch {}
  try { state?.inputWriter?.dispose(); } catch { /* expected: dispose() is best-effort teardown; a throw here must never block session cleanup */ }
  try {
    if (state?.ptyProcess && !state.ptyClosed) state.ptyProcess.kill();
  } catch {}
  sessions.delete(sessionId);
  if (preStartGrid && preStartGrid.sessionId === sessionId) preStartGrid = null; // A late resize for the incarnation just torn down must not become the next one's creation grid
  noteSessionCountChanged();
  try {
    await Promise.resolve(headless.handleMessage({ type: 'destroy', sessionId }));
  } catch (err) {
    hostError(sessionId, err, { code: 'headless_destroy_failed' });
  }
  // Keep the route owned by this host until mirror disposal completes. If the
  // parent unregisters first, late browser controls fall through to the legacy
  // worker and can create a headless-only ghost for this session id.
  if (state) send({ type: 'host-closed', sessionId, reason });
}

function schedulePostExitCleanup(sessionId) {
  const state = getPoolSession(sessionId);
  if (!state || state.postExitShutdownTimer) return;
  state.postExitShutdownTimer = setTimeout(() => {
    cleanupSession(sessionId, 'post-exit-ttl')
      .catch((err) => hostError(sessionId, err, { code: 'session_cleanup_failed' }));
  }, POST_EXIT_HEADLESS_TTL_MS);
  state.postExitShutdownTimer.unref?.();
}

function createSessionState(sessionId, o) {
  const state = {
    sessionId,
    ptyProcess: null,
    ptyClosed: false,
    loginBlocked: null, // Set on a login trip; 'input' is then dropped
    preAttachInput: createPreAttachInputQueue({ sendFailedAck: (ack) => send(ack) }), // 'input' frames held before the writer existed (drained in attachSessionProcess)
    postExitShutdownTimer: null,
    exitFinalizeTimer: null,
    suppressPtyHeadlessUntilInput: !!o.suppress,
    workerDisplayContext: o.displayContext || null,
    suppressedPtyHeadlessBytes: 0,
    cols: o.cols,
    rows: o.rows,
    seq: 0, // Monotonic per-session data counter, socket-protocol-only (see buildSessionsState)
    ...modelProcessGenerationMetadata(o.modelProcessGeneration),
    ...modelStorageRootsMetadata(o.modelStorageRoots),
    ...modelExecutionRecipeMetadata(o.modelExecutionRecipe), ...launchEnvironmentMetadata(o.launchEnvironment),
    cmd: String(o.cmd || ''),
    cwd: o.cwd || '',
    name: o.name || '',
    outputEpoch: String(o.outputEpoch || ''),
  };
  state.mirrorFeed = createHostedMirrorFeedCoalescer({
    cmd: () => state.cmd || '',
    // Same `receivedAt` ->
    // `hostReceivedAt` relay as the dedicated host (workers/session-host-process.js) -- this op
    // never leaves this process, so the stamp rides the 'typing-stage' message instead.
    deliver: (data, meta) => {
      if (!data) return;
      if (process.env.CTM_DEBUG_MIRROR_FEED) console.error(`[mirror-feed-debug] deliver sid=${sessionId.slice(0, 8)} bytes=${data.length}`);
      Promise.resolve(headless.handleMessage({
        type: 'feed', sessionId, data, hostReceivedAt: meta && meta.receivedAt,
      }))
        .then(() => { if (process.env.CTM_DEBUG_MIRROR_FEED) console.error(`[mirror-feed-debug] fed-ok sid=${sessionId.slice(0, 8)} bytes=${data.length}`); })
        .catch((err) => hostError(sessionId, err, { code: 'headless_feed_failed' }));
    },
  });
  sessions.set(sessionId, state);
  return state;
}

// Post-spawn wiring shared by a fresh pty.spawn and a HandedOffPty inherited from a previous host.
function attachSessionProcess(state, proc) {
  const { sessionId } = state;
  state.ptyProcess = proc;
  // Every input byte goes through this event-loop writer on proc.fd, never node-pty's threadpool write().
  state.inputWriter = createPtyInputWriter({
    pty: proc,
    onOutcome: ({ inputSeq, bytes, outcome, code, ms, inputEpoch }) => {
      send({ type: 'input-ack', sessionId, inputSeq, bytes, outcome, ...(code ? { code } : {}), ...(inputEpoch ? { inputEpoch } : {}), ms });
    },
  });
  proc.onData((data) => {
    const text = String(data || '');
    const displayText = state.workerDisplayContext ? formatWorkerTerminalOutput(state.workerDisplayContext, text) : text;
    if (state.suppressPtyHeadlessUntilInput) {
      state.suppressedPtyHeadlessBytes += text.length;
    } else if (displayText) {
      state.mirrorFeed.feed(displayText);
    }
    state.seq += 1;
    send({ type: 'data', sessionId, data: text });
  });
  proc.onExit(({ exitCode, signal, exitSource }) => {
    state.ptyClosed = true;
    if (exitSource) state.exitSource = exitSource;
    // Only a DIFFERENT entry owning the id is the window; an absent entry keeps today's frame.
    const owner = getPoolSession(sessionId); if (owner && owner !== state) return;
    // node-pty may enqueue its final data event just after the exit callback: drain it into the mirror first.
    state.exitFinalizeTimer = setTimeout(() => {
      state.exitFinalizeTimer = null;
      const still = getPoolSession(sessionId); if (still && still !== state) return; // The id can be replaced in the drain too
      const finalDisplayText = state.workerDisplayContext ? flushWorkerTerminalOutput(state.workerDisplayContext) : ''; if (finalDisplayText && !state.suppressPtyHeadlessUntilInput) state.mirrorFeed.feed(finalDisplayText);
      state.mirrorFeed.flush({ force: true });
      send({ type: 'exit', sessionId, exitCode, signal, ...(exitSource ? { exitSource } : {}) });
      schedulePostExitCleanup(sessionId);
    }, POST_EXIT_PTY_DRAIN_MS);
  });
  state.preAttachInput.drain(state.inputWriter); // The writer exists -- flush held frames in arrival order (synchronous, so no later frame interleaves)
}

async function startSession(msg) {
  const sessionId = String(msg.sessionId || '');
  if (!sessionId || sessions.has(sessionId)) return;
  const cols = Number(msg.cols || 120) || 120;
  const rows = Number(msg.rows || 30) || 30;
  const committed = preStartGrid && preStartGrid.sessionId === sessionId ? preStartGrid : null; preStartGrid = null; // A `resize` already committed for this session is the LATEST committed grid -- the start frame's creation grid must not overwrite it (frames can arrive out of order)
  const state = createSessionState(sessionId, {
    cols: committed ? committed.cols : cols, rows: committed ? committed.rows : rows, suppress: msg.suppressPtyHeadlessUntilInput, cmd: msg.cmd, cwd: msg.cwd, name: msg.name, outputEpoch: msg.outputEpoch,
    modelProcessGeneration: modelProcessGenerationFromEnv(msg.env),
    modelStorageRoots: modelStorageRootsFromEnv(msg.env), launchEnvironment: msg.launchEnvironment,
    displayContext: isWorkerDisplaySession({ env: msg.env }) ? { agentRole: 'worker', _workerAgent: workerAgentOf({ env: msg.env }), cwd: msg.cwd || '' } : null,
  });
  try {
    const createMessage = { type: 'create', sessionId, cols: state.cols, rows: state.rows, outputEpoch: String(msg.outputEpoch || '') }; // The mirror is born at the same committed grid
    await Promise.resolve(headless.handleMessage(createMessage));
    const initialHeadlessData = typeof msg.initialHeadlessData === 'string' ? msg.initialHeadlessData : '';
    if (initialHeadlessData) {
      // Not awaited: a multi-MB seed's sync xterm parse would hold pty.spawn() behind it; order still holds (per-session op queue).
      Promise.resolve(headless.handleMessage({ type: 'feed', sessionId, data: initialHeadlessData, seed: true, seedAligned: msg.initialHeadlessSeed?.aligned === true, forwardDriftSeamRow: msg.initialHeadlessSeed?.seamRow }))
        .catch((err) => hostError(sessionId, err, { code: 'headless_seed_feed_failed' }));
    }
    const childEnv = msg.env || process.env;
    const recipe = modelExecutionRecipeFromEnv(childEnv);
    state.modelExecutionRecipe = recipe && recipe.ctmSessionId === sessionId && recipe.processGeneration === state.modelProcessGeneration ? recipe : undefined;
    // A missing CLI (auto-update symlink window) would exec-fail silently (exit 1, no transcript): resolve first.
    const ready = await waitForLaunchCommand(msg.cmd, childEnv);
    if (!ready.ok) throw new Error(ready.detail);
    if (process.platform === 'win32' && !(msg.cmd && (String(msg.cmd).toLowerCase() === String(envValue(childEnv, 'ComSpec', 'win32') || '').toLowerCase() || isPeImage(msg.cmd)))) throw new Error(`not an executable image (Win32 error 193 would follow): ${msg.cmd}`); // Refuse a win32 command ConPTY cannot create -- its Win32 193 arrives ASYNC and would kill the whole pool.
    const proc = pty.spawn(msg.cmd, ptyLaunchArgs(msg, { platform: process.platform }), { // Spawn at the LATEST committed grid — a resize handled during the awaits above wins over the create frame.
      name: msg.name || 'xterm-256color',
      cols: state.cols || cols,
      rows: state.rows || rows,
      cwd: msg.cwd || process.cwd(),
      env: childEnv,
    });
    attachSessionProcess(state, proc);
    // Fresh spawns only; a no-op unless msg.env came from buildSandboxCliEnv.
    armSessionLoginTripwire({ proc, env: childEnv, onBlocked: (record) => { state.loginBlocked = record; send({ type: 'host-diagnostic', sessionId, event: 'login-attempt-blocked', details: { id: record.id, excerpt: record.excerpt } }); } });
    send({ type: 'started', sessionId, pid: proc.pid, cols: state.cols || cols, rows: state.rows || rows, ...modelProcessGenerationMetadata(state.modelProcessGeneration), ...modelStorageRootsMetadata(state.modelStorageRoots), ...modelExecutionRecipeMetadata(state.modelExecutionRecipe), ...launchEnvironmentMetadata(state.launchEnvironment), ...windowsPtyMetadata() });
  } catch (err) {
    hostError(sessionId, err, { code: 'spawn_failed' });
    send({ type: 'exit', sessionId, exitCode: 1, signal: null, spawnFailed: true });
    await cleanupSession(sessionId, 'spawn-failed');
  }
}
function handleHeadlessMessage(sessionId, message) {
  const payload = message || {};
  const state = sessionId ? getPoolSession(sessionId) : null;
  if (payload.type === 'release-pty-headless-feed') {
    if (state) state.suppressPtyHeadlessUntilInput = false;
    return;
  }
  if (payload.type === 'destroy') {
    cleanupSession(sessionId, 'destroy')
      .catch((err) => hostError(sessionId, err, { code: 'session_cleanup_failed' }));
    return;
  }
  // A retired host can still receive a late ACK/keyframe already queued over
  // IPC. It must not recreate emitter state after cleanup.
  if (!state) {
    // mirrors-report is a global op — it has no
    // sessionId, so there is never a `state` for it. Route it through the shared
    // headless-term-service handler anyway; it replies via the bound postMessage,
    // which wraps as a sessionId-less 'headless-message' the parent forwards through
    // _handlePoolMessage -> 'headless-message' -> _emitHeadlessMessage, same transport
    // every other headless op already uses.
    // 'trim-mirrors' is a global op for the same reason 'mirrors-report' is -- it
    // sweeps every session's mirror, so it carries no sessionId and never has a `state`.
    // Both are synchronous, allocation-light, and touch no filesystem: this process
    // multiplexes every session's PTY, so gzip/file I/O here would stall all of them.
    if (payload.type === 'mirrors-report' || payload.type === 'trim-mirrors' || payload.type === 'drop-painted') {   // Drop-painted removes a deleted session's painted-row directory by path (async fs, no terminal needed)
      Promise.resolve(headless.handleMessage(payload))
        .catch((err) => hostError(sessionId, err, { code: 'headless_message_failed' }));
      return;
    }
    // Previously this branch used to fall out silently for every other op. The route is
    // live (postHeadlessMessage returned true), so the caller is already waiting on a bounded
    // deadline -- dropping the request made a served-but-empty mirror indistinguishable from a
    // hung host, and cost minutes of "The agent did not respond while resuming." per resume. Answer
    // from the shared table (lib/headless-missing-reply.js) instead.
    for (const reply of headlessMissingReplies({ ...payload, sessionId })) {
      send({ type: 'headless-message', sessionId, message: reply });
    }
    return;
  }
  if (state.mirrorFeed) state.mirrorFeed.flush({ force: false });
  Promise.resolve(headless.handleMessage(payload))
    .catch((err) => hostError(sessionId, err, { code: 'headless_message_failed' }));
}

function getPoolSession(id) { return sessions.get(id); }
async function shutdownSession(sessionId) {
  const state = getPoolSession(sessionId);
  try {
    if (state?.ptyProcess && !state.ptyClosed) state.ptyProcess.kill();
  } catch {}
  await cleanupSession(sessionId, 'shutdown');
}

async function shutdownAll() {
  await Promise.allSettled(Array.from(sessions.keys()).map((sessionId) => shutdownSession(sessionId)));
  try { await headless.close(); } catch {}
  // Reply before exiting so the primary's terminateAll() can confirm every
  // hosted session was actually torn down instead of always racing a blind
  // SIGTERM against this process.
  send({ type: 'shutdown-all-ack' });
  setTimeout(() => process.exit(0), 0);
}
// Sessions[] entry for the socket 'hello' -> 'state' reply. Content-
// shape only, no serialized terminal data (that follows per-session as
// 'snapshot' messages -- see requestSerializeForSocket/handleHello below).
function buildSessionsState() {
  const list = [];
  for (const [sessionId, state] of sessions) {
    list.push({
      sessionId,
      pid: state.ptyProcess ? state.ptyProcess.pid : 0,
      cols: state.cols,
      rows: state.rows,
      seq: state.seq || 0,
      phase: state.ptyClosed ? 'exited' : 'running',
      headlessReady: headless.hasTerminal(sessionId),
      ...modelProcessGenerationMetadata(state.modelProcessGeneration),
      ...modelStorageRootsMetadata(state.modelStorageRoots),
      ...modelExecutionRecipeMetadata(state.modelExecutionRecipe), ...launchEnvironmentMetadata(state.launchEnvironment),
      ...(state.exitSource ? { exitSource: state.exitSource } : {}),
    });
  }
  return list;
}

let _snapshotReqSeq = 0;
const _pendingSnapshotRequests = new Map(); // requestId -> resolve

// Reuse the existing headless 'serialize' op; its reply still flows out via send(), and also resolves this promise.
function requestSerializeForSocket(sessionId, op = 'serialize') {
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
  hostId: `pool-${process.pid}`, workerPath: __filename, controlSocketPath: CONTROL_SOCKET_PATH,
  listSessions: () => Array.from(sessions.values()), serialize: requestSerializeForSocket, mirrorStatus: (sessionId) => requestSerializeForSocket(sessionId, 'mirror-status'), headless, send, log: (l) => console.log(l),
});
const stateFromEntry = (e) => createSessionState(e.sessionId, {
  cols: e.cols, rows: e.rows, suppress: e.suppressPtyHeadlessUntilInput, displayContext: e.workerDisplayContext, cmd: e.cmd, cwd: e.cwd, name: e.name, outputEpoch: e.outputEpoch,
  modelProcessGeneration: e.modelProcessGeneration, ...modelStorageRootsMetadata(e.modelStorageRoots), ...modelExecutionRecipeMetadata(e.modelExecutionRecipe, { sessionId: e.sessionId, processGeneration: e.modelProcessGeneration }), launchEnvironment: e.launchEnvironment,
});
// A successor host rebuilds its sessions from the manifest BEFORE its control socket listens.
const handoffRestored = !handoffManifestFromArgv() ? Promise.resolve() : handoff.restore(handoffManifestFromArgv(), {
  adopt: (e, proc) => { const st = stateFromEntry(e); attachSessionProcess(st, proc); st.seq = e.seq; },
  markInvalid: (e) => { const st = stateFromEntry(e); st.ptyClosed = true; st.exitSource = 'handoff-invalid'; schedulePostExitCleanup(e.sessionId); },
}).then(() => { ipcConnected = false; enterLinger(); /* no IPC channel: linger until a controller dials */ })
  .catch((err) => { console.error(`[handoff] restore failed: ${err && err.stack}`); process.exit(1); });

// Reuse the real scrollback-snapshot-store (best-effort: any failure resolves false and the caller still exits).
let _snapshotStore = null;
function _getSnapshotStore() {
  if (!HOST_SNAPSHOT_DIR) return null;
  if (!_snapshotStore) _snapshotStore = createScrollbackSnapshotStore({ dir: HOST_SNAPSHOT_DIR });
  return _snapshotStore;
}

async function snapshotSessionForLinger(sessionId) {
  const store = _getSnapshotStore();
  if (!store) return false;
  let result;
  try {
    result = await requestSerializeForSocket(sessionId);
  } catch { return false; }
  if (!result || typeof result.data !== 'string') return false;
  return store.writeAsync(sessionId, {
    data: result.data,
    cols: Number(result.cols) || 0,
    rows: Number(result.rows) || 0,
    ts: Date.now(),
  });
}

// TTL expiry -- snapshot every live session and exit 89 regardless of snapshot failures.
async function onLingerExpire() {
  lingering = false;
  lingerTimer = null;
  try {
    for (const [sessionId, state] of Array.from(sessions)) {
      if (pooledKillAction(state, { trigger: 'linger' }) !== 'linger') continue;
      try { await snapshotSessionForLinger(sessionId); } catch { /* expected: best-effort snapshot, must not block exit */ }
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
// only actually enters linger once BOTH transports have nothing live (a channel
// flip from IPC to socket control, or vice versa, must never itself be mistaken
// for total control loss).
function checkControlLoss() {
  if (lingering) return;
  if (ipcConnected) return;
  if (activeControlConn && !activeControlConn.destroyed) return;
  enterLinger();
}

// The ack type must match the request type: terminateAll()'s bounded ack race keys on
// 'shutdown-ack' (per-session/dedicated) vs 'shutdown-all-ack' (pool-wide); a mismatched ack
// would burn the full ack timeout.
function handleShutdownIntent(msg, ackType) {
  const intent = msg && msg.intent ? msg.intent : 'user';
  if (intent === 'restart') {
    // Ack FIRST so a caller's bounded wait (e.g. terminateAll()'s ack race)
    // resolves promptly, then linger immediately -- do not wait for the channel to
    // actually close, per the explicit restart-intent semantics.
    send({ type: ackType });
    enterLinger({ lingerMs: msg && Number.isFinite(Number(msg.lingerMs)) ? Number(msg.lingerMs) : HOST_LINGER_MS });
    return;
  }
  shutdownAll().catch((err) => hostError('', err, { code: 'shutdown_failed' }));
}

async function handleHello(msg, ctx) {
  const role = controlConnectionRole(msg);
  if (role === CONTROL_CONNECTION_ROLE.CONTROLLER) {
    activeControlConn = ctx.conn || null;
    // A fresh controller hello is a new control connection -- cancel any pending linger.
    cancelLinger();
    handoff.resumeRestored(); // A successor starts reading its inherited PTYs only once a controller is attached
  }
  // ProtocolVersion is echoed unconditionally -- the dialer (manager or
  // probeHostAlive) is what decides whether it matches; this worker doesn't
  // validate the hello's own protocolVersion.
  ctx.reply({ type: 'state', recoveryShutdownVersion: 1, protocolVersion: PROTOCOL_VERSION, floorVersion: FLOOR_VERSION, closureHash: HOST_CLOSURE.closureHash, closureFiles: HOST_CLOSURE.closureFiles, sessions: buildSessionsState(), threadpool: _threadpoolSnapshotForState() });
  if (role === CONTROL_CONNECTION_ROLE.CONTROLLER) probeHold.release(); // probe: held frames go out AFTER `state` (the dial ignores earlier frames)
  if (role === CONTROL_CONNECTION_ROLE.PROBE) return;
  for (const [sessionId, state] of Array.from(sessions)) {
    const result = await requestSerializeForSocket(sessionId);
    if (!result) continue;
    ctx.reply({
      type: 'snapshot',
      sessionId,
      data: result.data,
      seq: state.seq || 0,
      cols: Number(result.cols) || state.cols,
      rows: Number(result.rows) || state.rows,
    });
  }
}

// Single dispatch point for both transports (ctx is null on the IPC path).
function handleControlMessage(msg, ctx) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'hello') {
    if (ctx) handleHello(msg, ctx).catch((err) => hostError('', err, { code: 'control_hello_failed' }));
    return;
  }
  if (handoff.intercept(msg, ctx ? ctx.reply : send)) return;
  if (msg.type === 'recover-shutdown-session') { qualifiedRecoveryShutdown(msg, { isCurrentController: () => !!ctx?.conn && ctx.conn === activeControlConn && !ctx.conn.destroyed, getState: getPoolSession, shutdown: shutdownSession, readViewport: (id) => requestSerializeForSocket(id, 'getViewportText'), reply: ctx ? ctx.reply : send }).catch((error) => hostError(msg.sessionId, error, { code: 'recovery_shutdown_failed' })); return; }
  handleMessage(msg);
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const sessionId = String(msg.sessionId || '');
  const state = sessionId ? getPoolSession(sessionId) : null;
  switch (msg.type) {
    case 'start':
      Promise.resolve(startSession(msg)).catch((err) => {
        hostError(sessionId, err, { code: 'spawn_failed' });
        send({ type: 'exit', sessionId, exitCode: 1, signal: null, spawnFailed: true });
        if (sessionId) {
          cleanupSession(sessionId, 'spawn-failed')
            .catch((cleanupErr) => hostError(sessionId, cleanupErr, { code: 'session_cleanup_failed' }));
        }
      });
      break;
    case 'input':
      if (state) state.suppressPtyHeadlessUntilInput = false;
      // Never call ptyProcess.write() for input -- state.inputWriter writes directly to proc.fd on the
      // event loop (fs.writeSync), off the libuv threadpool entirely. After a login trip, input is refused
      // HERE. A frame arriving before the writer exists is held on state.preAttachInput and drained in
      // attachSessionProcess; a frame with no session to wait for is refused, never dropped (lib/session-host-preattach-input.js).
      handleHostInputFrame({ queue: state?.preAttachInput, writer: state?.inputWriter, ptyClosed: !!state?.ptyClosed, loginBlocked: state?.loginBlocked, startBegun: !!state, hasProcess: !!state }, { sessionId, data: msg.data, inputSeq: Number(msg.inputSeq) || 0, inputEpoch: msg.inputEpoch }, (ack) => send(ack));
      break;
    case 'destroy':
      // Kill(SIGHUP) -> proc.destroy() -> cleanupSession for callers that must know the PTY object is gone.
      if (state?.ptyProcess && !state.ptyClosed) {
        try { state.ptyProcess.kill('SIGHUP'); } catch { /* expected: the pty may already be dead/gone by the time destroy runs */ }
        try { state.ptyProcess.destroy?.(); } catch { /* expected: destroy() best-effort teardown of node-pty's own streams; never fatal */ }
      }
      cleanupSession(sessionId, 'destroy')
        .catch((err) => hostError(sessionId, err, { code: 'session_cleanup_failed' }));
      break;
    case 'resize': {
      const cols = Number(msg.cols || 0);
      const rows = Number(msg.rows || 0);
      if (state && cols > 0 && rows > 0) {
        state.cols = cols;
        state.rows = rows;
        if (state.ptyProcess && !state.ptyClosed) state.ptyProcess.resize(cols, rows);
        Promise.resolve(headless.handleMessage({ type: 'resize', sessionId, cols, rows }))
          .catch((err) => hostError(sessionId, err, { code: 'headless_resize_failed' }));
      } else if (sessionId && cols > 0 && rows > 0) { preStartGrid = { sessionId, cols, rows }; } // This session has not started yet, so the frame is a grid committed for it; keep it so `startSession` spawns at it rather than at the start frame's creation grid
      break;
    }
    case 'pause':
      if (state?.ptyProcess && !state.ptyClosed) {
        try { state.ptyProcess.pause(); } catch (err) {
          hostError(sessionId, err, { code: 'pty_pause_failed' });
        }
      }
      break;
    case 'resume':
      if (state?.ptyProcess && !state.ptyClosed) {
        try { state.ptyProcess.resume(); } catch (err) {
          hostError(sessionId, err, { code: 'pty_resume_failed' });
        }
      }
      break;
    case 'kill': {
      const action = pooledKillAction(state);
      if (action === 'kill-pty') {
        // The manager's win32 stop path (a signal argument throws there, so it goes through the
        // seam); POSIX keeps node-pty's own leader-only kill, unchanged.
        if (supportsGracefulSignal()) state.ptyProcess.kill(msg.signal || undefined);
        else killPty(state.ptyProcess);
      } else if (action === 'cleanup' && sessionId) {
        cleanupSession(sessionId, 'kill')
          .catch((err) => hostError(sessionId, err, { code: 'session_cleanup_failed' }));
      }
      break;
    }
    case 'headless':
      handleHeadlessMessage(sessionId, msg.message || {});
      break;
    case 'shutdown':
    case 'shutdown-session': // floor frame: retire ONE session (ack once gone), never the pool
      if (sessionId) {
        shutdownSession(sessionId).then(() => { if (msg.type === 'shutdown-session') send({ type: 'shutdown-session-ack', sessionId }); })
          .catch((err) => hostError(sessionId, err, { code: 'session_cleanup_failed' }));
      } else {
        handleShutdownIntent(msg, 'shutdown-ack');
      }
      break;
    case 'shutdown-all':
      handleShutdownIntent(msg, 'shutdown-all-ack');
      break;
    case 'check-empty-exit':
      if (Number.isFinite(msg.emptySince)) emptySince = msg.emptySince;
      checkEmptyExit();
      break;
  }
}

process.on('message', (msg) => handleControlMessage(msg, null));
// Losing the IPC channel is no longer suicide -- it enters a bounded linger
// (see checkControlLoss/enterLinger) UNLESS a live socket control connection has
// already taken over (the expected shape of the control flip once a caller dials
// the socket and says hello: IPC keeps existing but stops being used for control).
process.on('disconnect', () => {
  ipcConnected = false;
  checkControlLoss();
});
// A stop signal takes every PTY down WITH this host.
// Killing only the port listeners left a pool alive as ppid 1 with a real claude and its
// `gh auth login --web` grandchild. ptyProcess.kill() signals only the leader, so
// these signal the PTY's process GROUP. The IPC `disconnect` linger stays (primary restarts).
const PTY_SIGNAL_TEARDOWN_CEILING_MS = 2000; // hang ceiling for shutdownAll(), not a latency expectation
let signalShutdownStarted = false;
function signalPtyGroup(state, signal) {
  // Through the seam (win32: pty.kill(); POSIX: the old body -- group signal, report, leader pid).
  const proc = state && state.ptyProcess;
  if (!proc || (supportsGracefulSignal() && !proc.pid)) return false;
  return killPty(proc, { signal, report: (error) => process.stderr.write(`[pool] ${signal} to pty group ${proc.pid} failed (${error?.code || error}); signalling the leader pid\n`) });
}
function shutdownOnSignal() {
  if (signalShutdownStarted) return; // re-entry guard
  signalShutdownStarted = true;
  const states = [...sessions.values()]; // snapshot: shutdownAll() removes entries from `sessions`
  for (const state of states) { if (!state.ptyClosed) signalPtyGroup(state, 'SIGHUP'); }
  // SIGKILL every group before exiting (also on the graceful path: a HUP-ignoring grandchild must not survive).
  const killAll = () => { for (const state of states) signalPtyGroup(state, 'SIGKILL'); };
  /* deadline-exempt: a process-lifecycle hang ceiling, not a derived inner budget -- the one ref'd timer is what guarantees this host exits even if shutdownAll() never settles */
  const ceiling = setTimeout(() => { killAll(); process.exit(0); }, PTY_SIGNAL_TEARDOWN_CEILING_MS);
  shutdownAll().then(() => { clearTimeout(ceiling); killAll(); }, (err) => { hostError('', err, { code: 'shutdown_failed' }); killAll(); process.exit(0); });
}
// Through the seam. win32 never runs another process's signal listener, so the same shutdown
// function is reached by the manager's `platform-shutdown` message; `shutdown-all` and
// `shutdown-session` stay the pool's Windows stop path.
onShutdownRequest(shutdownOnSignal, { signals: ['SIGTERM', 'SIGHUP'] });
// Calling process.exit(1) in the
// same turn as a spawn closes the masters with node-pty's helpers still pre-exec, which parks them
// in XNU's carrier wait and strands them as ppid-1 orphans. SIGHUP every open
// PTY group synchronously first -- the exit code and the log line are unchanged, and for an
// already-exec'd child a SIGHUP before exit has the same effect as the kernel hang-up at exit.
process.on('uncaughtException', (err) => {
  hostError('', err, { code: 'uncaught_exception' });
  for (const state of sessions.values()) { if (!state.ptyClosed) signalPtyGroup(state, 'SIGHUP'); }
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  hostError('', err, { code: 'unhandled_rejection' });
  for (const state of sessions.values()) { if (!state.ptyClosed) signalPtyGroup(state, 'SIGHUP'); }
  process.exit(1);
});

// Control socket, served alongside IPC. A truncated/oversized/garbage
// frame destroys ONLY that connection (host + PTYs survive) -- never throws
// to top level. Multiple connections may be open; only the most recently
// hello'd one is `activeControlConn` and gets live broadcasts (see send()).
// Bootstrap through the shared helper (workers/secure-control-listener.js
// startHostControlServer), exactly as workers/session-host-process.js does. On POSIX the path in
// CTM_HOST_CONTROL_SOCKET is the endpoint (mkdir 0700 / chmod 0600 there); on win32 the endpoint --
// a named pipe, secret included -- arrives in the manager's fork IPC `host-endpoint` frame, never in
// the environment, and every accepted socket runs the mutual handshake before the first frame.
const controlServer = net.createServer();
controlServer.on('error', (err) => hostError('', err, { code: 'control_socket_error' }));
startHostControlServer(controlServer, CONTROL_SOCKET_PATH, {
  awaitEndpoint: require('../lib/env-flags.js').strFlag('CTM_HOST_CONTROL_ENDPOINT', '') === 'ipc',
  whenReady: handoffRestored,
  onNoEndpoint: () => send({ type: 'ready', pid: process.pid, closureHash: HOST_CLOSURE.closureHash }),
  onReady: () => send({ type: 'ready', pid: process.pid, closureHash: HOST_CLOSURE.closureHash }),
  onFailure: (err, stage, done) => hostError('', err, { code: stage === 'directory' ? 'control_socket_dir_failed' : 'control_socket_chmod_failed' }, done),
  onConnection: (conn) => {
    const decoder = createFrameDecoder({
      maxFrameBytes: MAX_FRAME_BYTES,
      onFrame: (msg) => {
        try {
          handleControlMessage(msg, { conn, reply: (obj) => writeFrame(conn, obj) });
        } catch (err) {
          hostError('', err, { code: 'control_message_failed' });
          try { conn.destroy(); } catch { /* expected: already gone */ }
        }
      },
      onError: () => { try { conn.destroy(); } catch { /* expected: already gone */ } },
    });
    conn.on('data', (chunk) => decoder.push(chunk));
    conn.on('close', () => {
      // This connection was the active control conn -- re-check whether BOTH transports are now gone.
      if (activeControlConn === conn) { activeControlConn = null; checkControlLoss(); }
    });
    conn.on('error', () => { try { conn.destroy(); } catch { /* expected: already gone */ } });
  },
});

// Host self-truth watchdog: a worker_thread reads a SharedArrayBuffer stamped before every headless-term op, so a wedged main
// thread stays observable (lib/host-self-truth-watchdog.js). Deferred to setImmediate so new Worker() cannot delay the socket chmod.
setImmediate(() => startHostSelfTruthWatchdog({ role: 'session-host', hostId: `pool-${process.pid}` }));
function _threadpoolSnapshotForState() { try { const s = _threadpoolMonitor.snapshot(); return s ? { state: s.state, oldestPendingMs: Number(s.oldestPendingMs) || 0 } : null; } catch { return null; } /* expected: a state reply must never fail on the probe */ }
// Dead libuv threadpool = a named, REPORT-ONLY fact within 10s (lib/host-threadpool-monitor.js).
const _threadpoolMonitor = createHostThreadpoolMonitor({
  rootDir: getDataDir(),
  // Every frame names the sessions with an op in flight (5 oldest).
  extraSnapshot: () => ({ sessionOps: headless.oldestInFlightOps(5) }),
  onFrame: (frame) => send({ type: 'host-threadpool', pid: process.pid, ...frame }),
});
_threadpoolMonitor.start();
