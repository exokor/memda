'use strict';

// Survivor guards for the MCP gateway sidecar (workers/mcp-gateway-process.js).
//
// A gateway that outlives its Memda parent (orphan grace +
// HTTP adoption) used to kill itself on its first config reload after adoption:
// `process.send` stays a function after the IPC channel tears down, so a bare
// `process.send?.()` throws ERR_IPC_CHANNEL_CLOSED, and with no uncaughtException
// handler and a stderr pipe whose read end is the dead parent (EPIPE swallowed),
// the process exited with no trace anywhere. With no adoption signal, the parent
// needs several missed adopt heartbeats plus backoff before it forks a replacement —
// a window of :3458 blackout on every restart.
//
// Extracted here (not inlined in the worker) so the worker stays under its
// file-size ratchet baseline without shrinking or deleting the comments that
// record that history.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The ONLY process.send call site for the gateway. Returns false (never throws)
// when the channel is gone or half-torn.
function sendToParent(message) {
  if (process.connected !== true || typeof process.send !== 'function') return false;
  try { return process.send(message); } catch { return false; } // expected: half-torn channel — never let a status push kill a surviving gateway
}

// Last-resort crash log for a surviving (orphaned/adopted) gateway — the owner's
// heartbeat-miss detection is minutes-scale, so a durable local record of "why
// did the pid I was adopting just disappear" matters. Resolves ~/.memda/logs the
// same way the worker resolves its admin-token directory (os.homedir()/.memda/…),
// so a temp-HOME test process writes next to its own admin token, never to a
// real user's ~/.memda.
function crashLogPath() {
  return path.join(os.homedir(), '.memda', 'logs', 'mcp-gateway-crash.log');
}

function appendCrashLine(err) {
  try {
    const target = crashLogPath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const line = `${JSON.stringify({
      ts: new Date().toISOString(),
      pid: process.pid,
      code: (err && err.code) || null,
      message: String((err && err.message) || err),
      stack: (err && err.stack) || null,
    })}\n`;
    fs.appendFileSync(target, line);
  } catch { /* expected: a crash-log write failure must never mask the exit it is logging */ }
}

// Installed only when orphan survival is ON (see the worker's surviveEnabled branch).
// The worker's stderr is a PIPE whose read end is the (possibly SIGKILLed) parent.
// An orphan's very next console.warn — including the orphan watch's own "parent
// gone" line — raises EPIPE on the stream, and an unhandled stream 'error' kills
// the process: the orphan dies silently just after adoption. So: swallow write
// errors on both stdio streams, and turn any OTHER
// uncaught error into one crash-log line plus a clean exit(1) — never a silent
// death, and never a wedged half-alive gateway kept running after an arbitrary
// error (the owner's heartbeat replaces a dead one; it cannot replace a stuck one).
function installSurvivorGuards({ proc = process } = {}) {
  for (const stream of [proc.stdout, proc.stderr]) {
    stream?.on?.('error', () => { /* expected: EPIPE after parent death — logging must never kill a surviving gateway */ });
  }
  proc.on('uncaughtException', (err) => { appendCrashLine(err); proc.exit(1); });
}

// Gateway BOOT instrumentation — the
// missing link between "auto-migrate: already migrated" and the replacement
// fork's own ready line (ten boot steps, one log line). Extracted here
// (not inlined in mcp-gateway-client.js) purely to stay under that file's
// file-size ratchet baseline — logging only, no ordering/timing/heartbeat
// change. Every line uses the SAME `[mcp-gateway] ` prefix and a
// `+Nms since spawn` suffix (ms since THIS Memda process's own spawn, not
// the gateway's), so a log grep for one prefix finds the whole boot story.
function msSinceSpawn() {
  return Math.round(process.uptime() * 1000);
}

// Called right after _probeAndAdopt() resolves in _startInternal — `reason`
// is _probeAndAdopt's own diagnostic sibling field to `adopted` (see its own
// doc comment in mcp-gateway-client.js): 'no-listener' | 'no-status' |
// 'adopted' | 'no-token' | 'adopt-rejected' | 'generation-mismatch'.
function logProbeOutcome({ adopted, reason, pid }) {
  const generation = reason === 'adopted' ? 'match' : reason === 'generation-mismatch' ? 'mismatch' : 'none';
  console.log(`[mcp-gateway] probe outcome adopted=${!!adopted} pid=${adopted ? pid : '-'} generation=${generation} (+${msSinceSpawn()}ms)`);
}

// Called right after forkImpl() returns in _spawn() with the client instance
// itself (`client`) — owns bumping client.forkCount/client._lastForkAt too,
// so the call site in mcp-gateway-client.js stays a single line.
function noteFork(client, pid) {
  client.forkCount = (client.forkCount || 0) + 1;
  client._lastForkAt = Date.now();
  console.log(`[mcp-gateway] fork pid=${pid} attempt=${client.forkCount} (+${msSinceSpawn()}ms)`);
}

// Called from the child.on('message') ready branch in _spawn() — reads
// client._lastForkAt (set by noteFork above) for "ms after fork".
function noteReady(client, pid, port) {
  const sinceForkMs = client._lastForkAt ? Date.now() - client._lastForkAt : null;
  console.log(`[mcp-gateway] ready pid=${pid} port=${port} (+${msSinceSpawn()}ms, ${sinceForkMs}ms after fork)`);
}

// Called from _armAdoptedHealthWatch when missStreak reaches 3 — today
// `_scheduleRestart` is silent about WHY it was asked to restart; this line
// is that missing "why".
function logAdoptedHeartbeatMiss({ port }) {
  console.log(`[mcp-gateway] adopted gateway at port ${port} missed 3 heartbeats — restarting (+${msSinceSpawn()}ms)`);
}

// Called from _scheduleRestart — the restart decision itself, silent today.
function logRestartScheduled({ delayMs, streak, message }) {
  console.log(`[mcp-gateway] restart scheduled in ${delayMs}ms (streak=${streak}): ${message}`);
}

// Called
// from _spawn() right after the fork, once the systemd scope move settles —
// the SAME `[mcp-gateway] ` prefix + since-spawn suffix style as noteFork, so
// one grep shows the whole boot story (fork, scope, ready). A move that failed
// or was a no-op off systemd is reported here with its classified `reason`
// ('not-systemd' | 'disabled' | 'timeout' | ... ) rather than being swallowed:
// a gateway that silently stays in ctm.service's cgroup is exactly the bug
// this module exists to fix, so its absence must be visible in the log.
function logScopeMove({ pid, moved, reason }) {
  const suffix = reason ? ` reason=${reason}` : '';
  console.log(`[mcp-gateway] scope pid=${pid} moved=${!!moved}${suffix} (+${msSinceSpawn()}ms)`);
}

module.exports = {
  sendToParent,
  appendCrashLine,
  crashLogPath,
  installSurvivorGuards,
  logProbeOutcome,
  noteFork,
  noteReady,
  logAdoptedHeartbeatMiss,
  logRestartScheduled,
  logScopeMove,
};
