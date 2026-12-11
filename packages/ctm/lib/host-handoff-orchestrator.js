'use strict';

// Restart/resume: the PRIMARY side of a host handoff. After the restore loop,
// every adopted host that runs different code ('upgrade-pending') is REPLACED by a successor
// spawned from the files on disk, with its PTY masters inherited by fd, so the CLIs keep their
// pids and every live HostedPtyAdapter keeps its identity (sessionId, leases, activation epoch).
//
// Order (fixed by the host contract):
//   1. send `handoff`, await `handoff-spawned`           (writes/resizes from now on are QUEUED, never refused)
//   2. PROBE the successor (no PTY resume) and compare its running sessions with the adapters we route
//   3. re-point the adapters at the successor (hostId/socketPath/pid), detach them from the old conn
//   4. send `handoff-release`, await `handoff-ack`       (the old host then exits 90)
//   5. delete the old record, CONTROLLER-dial the successor (this hello resumes the PTYs) and adoptHost
//      with `reuse` so the existing adapters are re-wired in place; flush the queue in order
// Any failure before (4) sends `handoff-abort`: the old host resumes with zero loss. A failure after (4)
// is a host death: the existing dead-host path revives those sessions.

const crypto = require('node:crypto');
const { encodeFrame, assertFloorFrame, HANDOFF_DEADLINE_MS } = require('./host-control-protocol');
const {
  hostRegistryDir, resolveHostSocketPath, listHostRecords, writeHostRecord, removeHostRecord,
  unlinkSocketIfWithinRegistry, probeHostAliveDetailed, isProcessAlive,
} = require('./host-registry');
const { declareHostDead } = require('./adopted-host-redial');
const { ownPoolAdapters, ownPoolControlConn, ownPoolEndpoint } = require('./own-pool-handoff');

const HANDOFF_STALE_RETRY_MS = 600_000;
const ACK_TIMEOUT_MS = 3_000;
const PROBE_ATTEMPT_MS = 1_000;
const PROBE_RETRY_MS = 50;
const DIAL_TIMEOUT_MS = 3_000;
const QUEUE_CAP = 10_000; // messages held while the window is open (a handoff is 1-3 s; keystrokes are tiny)
const FAILURE_REASONS = Object.freeze([
  'successor-spawn-timeout', 'successor-dial-timeout', 'successor-dial-error', 'adopted-set-mismatch',
  'release-timeout', 'abort-timeout', 'handoff-in-progress-exceeded', 'successor-lost-after-release',
]);

let handoffSeq = 0;
const channels = new WeakMap(); // manager -> Map<hostId, channel>
const staleTimers = new WeakMap(); // manager -> Map<hostId, Timeout>

class HandoffFailure extends Error {
  constructor(reason, extra = {}) { super(reason); this.reason = reason; Object.assign(this, extra); }
}

function sleep(ms) {
  return new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
}

// ---- frame channel: the manager's _routeAdoptedFrame hands every `handoff-*` frame here ----
function channelMap(manager) {
  let map = channels.get(manager);
  if (!map) { map = new Map(); channels.set(manager, map); }
  return map;
}

function routeFrame(manager, hostId, msg) {
  const channel = channelMap(manager).get(hostId);
  if (!channel) return;
  if (msg.type === 'handoff-in-progress') { channel.inProgress += 1; return; } // writes are queued, so this is only counted
  if (channel.handoffId && msg.handoffId && msg.handoffId !== channel.handoffId) return;
  channel.frames.push(msg);
  for (const waiter of channel.waiters.splice(0)) waiter();
}

// First frame of one of `types` (or an unsolicited `handoff-aborted`), or null on timeout.
function waitFrame(channel, types, timeoutMs) {
  const take = () => {
    const i = channel.frames.findIndex((f) => types.includes(f.type) || f.type === 'handoff-aborted');
    return i >= 0 ? channel.frames.splice(i, 1)[0] : null;
  };
  const ready = take();
  if (ready) return Promise.resolve(ready);
  return new Promise((resolve) => {
    let timer = null;
    const wake = () => { const f = take(); if (f) { clearTimeout(timer); resolve(f); } else channel.waiters.push(wake); };
    timer = setTimeout(() => { const at = channel.waiters.indexOf(wake); if (at >= 0) channel.waiters.splice(at, 1); resolve(null); }, Math.max(1, timeoutMs));
    timer.unref?.();
    channel.waiters.push(wake);
  });
}

function send(conn, frame) { conn.write(encodeFrame(frame)); }

// ---- the write gate: queue every adapter post while the window is open, flush in order afterwards ----
function gateAdapters(adapters) {
  const queue = [];
  const reals = new Map();
  for (const [sessionId, adapter] of adapters) {
    let real = adapter._post;
    reals.set(sessionId, () => real);
    Object.defineProperty(adapter, '_post', {
      configurable: true,
      enumerable: true,
      // adoptHost(reuse) re-assigns _post; that lands in the setter and takes effect at open().
      set: (fn) => { real = fn; },
      get: () => (message) => {
        if (adapter.closed || queue.length >= QUEUE_CAP) return false;
        queue.push([adapter, message]);
        return true;
      },
    });
  }
  return {
    get queued() { return queue.length; },
    // Restores plain _post properties; flush=true replays the queue in order, false drops it.
    open({ flush }) {
      for (const [sessionId, adapter] of adapters) {
        const real = reals.get(sessionId)();
        delete adapter._post;
        adapter._post = real;
      }
      const held = queue.splice(0);
      if (flush) for (const [adapter, message] of held) adapter._post(message);
      return held.length;
    },
  };
}

// ---- adapter re-pointing (before release) and its inverse (abort) ----
function repoint(adapters, to) {
  const prev = new Map();
  for (const [sessionId, adapter] of adapters) {
    // Carry the control endpoint alongside the unix path, so an abort restores exactly the
    // transport the adapter had (a win32 pipe endpoint included) -- never just its `_socketPath`.
    prev.set(sessionId, { hostId: adapter._hostId, socketPath: adapter._socketPath, endpoint: adapter._endpoint, hostPid: adapter.hostPid, conn: adapter._socketConn });
    adapter._hostId = to.hostId;
    adapter._socketPath = to.socketPath;
    adapter._endpoint = to.endpoint;
    adapter.hostPid = to.pid;
    adapter._socketConn = null; // the old connection's close handler must not redial the old host
  }
  return () => {
    for (const [sessionId, adapter] of adapters) {
      const p = prev.get(sessionId);
      adapter._hostId = p.hostId; adapter._socketPath = p.socketPath; adapter._endpoint = p.endpoint; adapter.hostPid = p.hostPid; adapter._socketConn = p.conn;
    }
  };
}

function mapAbortReason(frame, fallback) {
  const reason = String(frame && frame.reason || '');
  return reason === 'deadline' ? 'handoff-in-progress-exceeded' : fallback;
}

function reportError(opts, tag, error, ctx) {
  if (opts.errorSink && typeof opts.errorSink.report === 'function') opts.errorSink.report(tag, error, ctx);
  else console.warn(`[host-handoff] ${tag}: ${error && error.message}`, ctx || '');
}

function liveAdapters(manager, hostId) {
  const adapters = new Map();
  for (const [sessionId, adapter] of manager.hosts) {
    if (adapter._hostId === hostId && adapter._adopted && !adapter.closed) adapters.set(sessionId, adapter);
  }
  return adapters;
}

function sameSet(a, b) {
  return a.size === b.size && [...a].every((x) => b.has(x));
}

async function probeSuccessor(ch, spawned, hostId, deadlineAt, probe = probeHostAliveDetailed, endpoint = null) {
  let last = { alive: false, reason: 'dial-error' };
  for (;;) {
    // The successor's endpoint (a win32 pipe has no socketPath) is what is probed; on
    // 'unix' it is the successor's own path, and endpointFromRecord would derive exactly the same one.
    last = await probe(
      { pid: spawned.successorPid, socketPath: spawned.successorSocketPath, endpoint, hostId },
      { dialTimeoutMs: PROBE_ATTEMPT_MS, includeState: true },
    );
    if (last.state && Array.isArray(last.state.sessions)) return last.state;
    if (last.reason === 'pid-dead' || ch.frames.some((f) => f.type === 'handoff-aborted')) break;
    if (Date.now() >= deadlineAt) break;
    await sleep(PROBE_RETRY_MS);
  }
  const timedOut = last.reason === 'dial-timeout' || (last.reason !== 'pid-dead' && Date.now() >= deadlineAt);
  throw new HandoffFailure(timedOut ? 'successor-dial-timeout' : 'successor-dial-error', { detail: last.reason });
}

// One handoff attempt. Resolves { ok:true, ... } or { ok:false, reason, attempted }; never rejects.
//
// opts.reason is 'upgrade' (default) or 'evacuate-threadpool'.
// An evacuation is not an upgrade -- the host is being replaced because its
// libuv pool is dead, so it does not need an 'upgrade-pending' compat entry to
// be eligible (any entry, or none, passes). The recovery-protected check stays
// first for both reasons, and 'upgrade' keeps today's check byte-for-byte.
async function handoffHost(manager, hostId, opts = {}) {
  const reason = opts.reason === 'evacuate-threadpool' ? 'evacuate-threadpool' : 'upgrade';
  if (manager.isRecoveryProtectedHost?.(hostId)) return { ok: false, attempted: false, reason: 'owner-recovery-pending' };
  const compat = manager.hostCompatibility.get(hostId);
  if (reason === 'upgrade' && (!compat || compat.reason !== 'upgrade-pending')) return { ok: false, attempted: false, reason: 'not-upgrade-pending' };
  // An own-pool host is
  // never adopted and carries no `_socketConn`, so `liveAdapters` finds nothing for it -- fall
  // back to the manager's own pool slot. Only when the adopted set is EMPTY (an adopted host's
  // adapter set, connection and old-host identity stay byte-for-byte what they were); everything
  // after this selection (begin/seal/spawn/probe/repoint/adopt/release/abort) is one shared path.
  const adoptedAdapters = liveAdapters(manager, hostId);
  const own = adoptedAdapters.size ? null : ownPoolAdapters(manager, hostId);
  const ownIsEmpty = !own || own.size === 0;
  const adapters = ownIsEmpty ? adoptedAdapters : own;
  const first = adapters.values().next().value;
  const endpoint = ownIsEmpty ? null : ownPoolEndpoint(manager);
  const conn = ownIsEmpty
    ? (first && first._socketConn && !first._socketConn.destroyed ? first._socketConn : null)
    : ownPoolControlConn(manager, hostId);
  if (!conn || !manager.dataDir) return { ok: false, attempted: false, reason: conn ? 'no-data-dir' : 'no-control-connection' };

  const deadlineMs = Number(opts.deadlineMs) > 0 ? Number(opts.deadlineMs) : HANDOFF_DEADLINE_MS;
  const handoffId = `ho-${++handoffSeq}-${crypto.randomBytes(3).toString('hex')}`;
  const pooled = first._pooled === true;
  // The successor's control endpoint is resolved for this platform (a test drives the
  // win32 branch from Linux with opts.platform). On 'unix' this is the same successor path as before;
  // on a win32 pipe it is a FRESH name and secret, handed to the successor over IPC, never the env.
  const platform = opts.platform || manager.platform || process.platform;
  // Own-pool adapters carry neither `_socketPath` nor a trustworthy `hostPid` (the pool may have
  // been re-forked since they were created), so the old host's identity comes from the live slot.
  const oldPid = ownIsEmpty ? first.hostPid : endpoint.pid;
  const oldSocketPath = ownIsEmpty ? first._socketPath : endpoint.socketPath;
  const sessionIds = [...adapters.keys()];
  const startedAt = Date.now();
  const deadlineAt = startedAt + deadlineMs;
  const slug = `${pooled ? 'pool' : sessionIds[0]}-${manager._bootSlug()}-ho${handoffSeq}`;
  const successorSocket = resolveHostSocketPath(manager.dataDir, `${slug}.sock`, { platform });
  const channel = { handoffId, frames: [], waiters: [], inProgress: 0 };
  const channelsForManager = channelMap(manager);
  channelsForManager.set(hostId, channel);
  const gate = gateAdapters(adapters);
  let undoRepoint = null;
  let released = false;
  let successorPid = 0;

  const abortOldHost = async (reason) => {
    // true when the old host confirmed (or already announced) the abort.
    if (channel.frames.some((f) => f.type === 'handoff-aborted')) return true;
    if (conn.destroyed) return false;
    try { send(conn, { type: 'handoff-abort', handoffId, reason }); }
    catch (error) { reportError(opts, 'handoff:abort-send', error, { hostId }); return false; } // REPORT: treated as an unconfirmed abort
    return (await waitFrame(channel, ['handoff-aborted'], ACK_TIMEOUT_MS)) !== null;
  };

  try {
    const frame = assertFloorFrame({
      type: 'handoff', handoffId, successorSocketPath: successorSocket.path,
      // The successor's endpoint travels with the frame so the old host can pass it to the
      // successor over IPC (a win32 pipe has no path to export; 'successorSocketPath' is '').
      successorEndpoint: successorSocket.endpoint,
      manifestPath: `${hostRegistryDir(manager.dataDir)}/handoff-${slug}.json`, deadlineMs,
    });
    send(conn, frame);

    const spawned = await waitFrame(channel, ['handoff-spawned'], deadlineMs);
    if (!spawned || spawned.type !== 'handoff-spawned') throw new HandoffFailure(mapAbortReason(spawned, 'successor-spawn-timeout'), { hostAborted: !!spawned, detail: spawned && spawned.reason });
    successorPid = spawned.successorPid;
    if (typeof opts.onSpawned === 'function') await opts.onSpawned(spawned); // test seam

    const state = await probeSuccessor(channel, spawned, hostId, deadlineAt, opts.probeHostAliveDetailed, successorSocket.endpoint); // test seam (undefined → real probe)
    const running = new Set(state.sessions.filter((s) => s && s.phase === 'running').map((s) => String(s.sessionId)));
    if (!sameSet(running, new Set(sessionIds))) throw new HandoffFailure('adopted-set-mismatch', { detail: `successor=${running.size} routed=${sessionIds.length}` });
    if (Date.now() >= deadlineAt) throw new HandoffFailure('handoff-in-progress-exceeded');

    const successorHostId = pooled ? `pool-${successorPid}` : `${hostId}-h${successorPid}`;
    undoRepoint = repoint(adapters, { hostId: successorHostId, socketPath: spawned.successorSocketPath, endpoint: successorSocket.endpoint, pid: successorPid });
    send(conn, { type: 'handoff-release', handoffId });
    const ack = await waitFrame(channel, ['handoff-ack'], ACK_TIMEOUT_MS);
    if (!ack || ack.type !== 'handoff-ack') {
      // No ack: if the old process is gone the release happened; otherwise it is still serving and must be aborted.
      if (ack || isProcessAlive(oldPid)) throw new HandoffFailure(mapAbortReason(ack, 'release-timeout'), { hostAborted: !!ack, detail: ack && ack.reason });
    }
    released = true;

    // The old host is exiting 90. Delete its record first (adoptHost's stale-listing prune must not resurrect it).
    try { await removeHostRecord(manager.dataDir, hostId); }
    catch (error) { reportError(opts, 'handoff:remove-old-record', error, { hostId }); } // REPORT: a stale record is pruned at next boot
    try { await unlinkSocketIfWithinRegistry(manager.dataDir, oldSocketPath); }
    catch (error) { reportError(opts, 'handoff:unlink-old-socket', error, { hostId }); } // REPORT: leftover socket file is harmless

    // The successor record names the SUCCESSOR's own endpoint (a fresh win32 pipe name and
    // secret), never a predecessor's -- writeHostRecord keeps a pipe endpoint verbatim, so it must be
    // set explicitly here.
    const record = { hostId: successorHostId, kind: pooled ? 'pool' : 'dedicated', pid: successorPid, socketPath: spawned.successorSocketPath, endpoint: successorSocket.endpoint, predecessorHostId: hostId };
    const dialed = await manager.dialHostState(record, { timeoutMs: DIAL_TIMEOUT_MS });
    if (!dialed.ok) throw new HandoffFailure('successor-lost-after-release', { detail: dialed.reason });
    const adopted = await manager.adoptHost({ record, preDialed: dialed, reuse: adapters });
    if (!sameSet(new Set(adopted.adoptedSessionIds), new Set(sessionIds))) {
      throw new HandoffFailure('successor-lost-after-release', { detail: 'adopted-set-mismatch' });
    }

    manager.hostCompatibility.delete(hostId);
    clearTimeout(staleTimers.get(manager)?.get(hostId)); // a success ends any stale re-attempt
    if (opts.hostHealth && typeof opts.hostHealth.moveHost === 'function') opts.hostHealth.moveHost(hostId, successorHostId);
    const flushed = gate.open({ flush: true });
    // The successor starts with an EMPTY viewer set
    // (its process never saw the old host's ws.viewing fan-out), so announce the replacement after the
    // gate has flushed: the server forgets the moved sessions' dedupe keys and re-posts their (unchanged)
    // viewer sets. Never on the failure/abort paths below -- those either revive the old host or declare it
    // dead, and the viewer state lives with a live host. A throwing listener is REPORTED, never fatal: the
    // handoff itself already succeeded.
    if (typeof manager.emit === 'function') {
      try {
        manager.emit('host-replaced', { oldHostId: hostId, successorHostId, sessionIds: [...sessionIds] });
      } catch (error) {
        reportError(opts, 'handoff:host-replaced-listener', error, { hostId }); // REPORT: the handoff itself succeeded
      }
    }
    const handoffMs = Date.now() - startedAt;
    for (const sessionId of sessionIds) opts.recordSessionDiagnostic?.(sessionId, 'host-handoff-complete', { oldHostId: hostId, successorHostId, handoffMs });
    return { ok: true, attempted: true, oldHostId: hostId, successorHostId, successorPid, sessionIds, handoffMs, flushed, inProgressReplies: channel.inProgress };
  } catch (error) {
    if (!(error instanceof HandoffFailure)) {
      reportError(opts, 'handoff:unexpected', error, { hostId }); // REPORT: converted to a closed-set failure below
    }
    let reason = error instanceof HandoffFailure ? error.reason : (released ? 'successor-lost-after-release' : 'successor-dial-error');
    if (released) {
      // Unrecoverable: the old host is gone and the successor is unusable. Treat as a host death.
      if (successorPid && isProcessAlive(successorPid)) {
        try { process.kill(successorPid, 'SIGKILL'); } catch (killError) { reportError(opts, 'handoff:kill-successor', killError, { successorPid }); }
      }
      gate.open({ flush: false });
      manager.hostCompatibility.delete(hostId);
      for (const adapter of adapters.values()) adapter._socketConn = null;
      // An OWN-POOL
      // set reached this branch exactly like an adopted one -- repoint() already moved it onto the
      // successor's hostId and the old pool slot is released -- but `_adopted` is what
      // declareHostDead's victim filter keys on, and an own-pool adapter never had it set. Without
      // this line the set would survive the death of the successor it was just re-pointed at,
      // silently posting into a released slot instead of exiting. The adopted path is untouched.
      if (!ownIsEmpty) for (const adapter of adapters.values()) adapter._adopted = true;
      const deadId = [...adapters.values()][0]._hostId;
      declareHostDead(manager, deadId, 0);
      manager.hostCompatibility.delete(deadId);
    } else {
      let abortAcked = true;
      if (!error.hostAborted) abortAcked = await abortOldHost(`primary:${reason}`);
      if (undoRepoint) undoRepoint();
      if (!abortAcked) reason = 'abort-timeout';
      gate.open({ flush: true });
    }
    for (const sessionId of sessionIds) opts.recordSessionDiagnostic?.(sessionId, 'host-handoff-failed', { reason, oldHostId: hostId, detail: error.detail });
    return { ok: false, attempted: true, reason, detail: error.detail, oldHostId: hostId, sessionIds };
  } finally {
    if (channelsForManager.get(hostId) === channel) channelsForManager.delete(hostId);
  }
}

// ---- stale flag and the slow re-attempt ----
async function setStale(manager, hostId, stale, opts) {
  const entry = manager.hostCompatibility.get(hostId);
  if (entry) entry.staleHost = stale;
  try {
    const record = (await listHostRecords(manager.dataDir)).find((r) => r && r.hostId === hostId);
    if (record) await writeHostRecord(manager.dataDir, { ...record, staleHost: stale, updatedAt: Date.now() });
  } catch (error) { reportError(opts, 'handoff:stale-record', error, { hostId }); } // REPORT: the in-memory flag still holds
}

function scheduleStaleRetry(manager, hostId, opts) {
  let timers = staleTimers.get(manager);
  if (!timers) { timers = new Map(); staleTimers.set(manager, timers); }
  clearTimeout(timers.get(hostId));
  const timer = setTimeout(() => {
    timers.delete(hostId);
    handoffStale(manager, hostId, opts).catch((error) => reportError(opts, 'handoff:stale-retry', error, { hostId }));
  }, Number(opts.staleRetryMs) > 0 ? Number(opts.staleRetryMs) : HANDOFF_STALE_RETRY_MS);
  timer.unref?.();
  timers.set(hostId, timer);
}

async function handoffStale(manager, hostId, opts) {
  if (!manager.hostCompatibility.get(hostId)?.staleHost) return null;
  const result = await handoffHost(manager, hostId, opts);
  if (result.ok) opts.rollup?.recordHandoff(hostId, 'recovered', result.sessionIds.length);
  else if (manager.hostCompatibility.get(hostId)?.staleHost) scheduleStaleRetry(manager, hostId, opts);
  return result;
}

// One immediate retry; a second failure marks the host stale and arms the slow re-attempt.
async function handoffHostWithRetry(manager, hostId, opts = {}) {
  let result = await handoffHost(manager, hostId, opts);
  if (!result.ok && result.attempted) result = await handoffHost(manager, hostId, opts);
  if (result.ok) opts.rollup?.recordHandoff(hostId, 'completed', result.sessionIds.length);
  else if (result.attempted) {
    opts.rollup?.recordHandoff(hostId, 'failed', 0);
    await setStale(manager, hostId, true, opts);
    scheduleStaleRetry(manager, hostId, opts);
  }
  return result;
}

// Restore-loop tail (server.js): upgrade every upgrade-pending host, serially. Never throws.
// skipHostIds names hosts the boot-time stall escalation has
// ALREADY decided to evacuate -- they are logged and left alone here, so no
// rollup/stale flag/10-minute retry can be armed against a stalled host.
async function runUpgradePendingHandoffs({ manager, skipHostIds = new Set(), log = console.log, ...opts } = {}) {
  const results = [];
  try {
    const hostIds = [...manager.hostCompatibility].filter(([, c]) => c && c.reason === 'upgrade-pending').map(([id]) => id);
    for (const hostId of hostIds) {
      if (skipHostIds.has(hostId)) {
        log(`[host-handoff] ${hostId} skipped: evacuating`);
        continue;
      }
      const result = await handoffHostWithRetry(manager, hostId, { ...opts, log });
      results.push(result);
      if (!result.attempted) {
        log(`[host-handoff] ${hostId} skipped: ${result.reason}`);
        opts.rollup?.recordHandoff?.(hostId, 'skipped');
        continue;
      }
      log(result.ok
        ? `[host-handoff] ${hostId} → ${result.successorHostId} ${result.sessionIds.length} sessions in ${result.handoffMs} ms`
        : `[host-handoff] ${hostId} failed: ${result.reason}${result.detail ? ` (${result.detail})` : ''} — host stays adopted, flagged stale`);
    }
  } catch (error) { reportError(opts, 'handoff:run', error); } // REPORT: handoffs are an optimization, never break boot
  return results;
}

module.exports = {
  HANDOFF_STALE_RETRY_MS, FAILURE_REASONS, routeFrame, handoffHost, handoffHostWithRetry,
  runUpgradePendingHandoffs, gateAdapters,
};
