'use strict';

// End a holder that `ps` PROVES is this checkout's oauth-proxy but that this CTM cannot authenticate to.
//
// Why: a live proxy of this checkout could hold 127.0.0.1:3459 while CTM could not authenticate to it --
// once because the record was gone and no secret was on disk, once because the secret on disk no longer
// matched. Both times recovery waited for the proxy's own linger exit. The old reject path also
// SIGTERMed the holder and spawned its replacement in the SAME tick, so the child died on EADDRINUSE
// until the port was actually free. The fix is: signal, wait for the pid to be gone, only then spawn.
//
// Anti-goals, enforced here: SIGKILL is never used, and a pid whose ps proof FAILS -- or a holder
// whose /_health says `draining:true` -- is never signalled. State-free by construction: every input and
// every effect is an argument (the port-holder.js doctrine). It lives here rather than in
// lib/oauth-proxy-supervisor.js because that file is at its frozen line ceiling
// (lint/file-size-freeze.json:16).

const { probeProxyProcess, isProcessAlive: defaultIsProcessAlive } = require('../model-proxy/proxy-instance-record');
const { _probeHealth } = require('./health-identity');

/** How long a signalled holder is given to exit before the caller stops waiting. */
const RETIRE_EXIT_WAIT_MS = 5000;
/** The cadence of that wait. */
const RETIRE_POLL_MS = 100;
/** The /_health read is bounded exactly as the port-holder probe's own is. */
const RETIRE_HEALTH_TIMEOUT_MS = 1000;

function _defaultLog(line) {
  process.stderr.write(`${line}\n`);
}

function _sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `open_streams` is reported only when the body really carries a count; `null` reads as `-`. */
function _openStreams(health) {
  return health && Number.isSafeInteger(health.open_streams) ? health.open_streams : null;
}

function _fetchHealth(port) {
  return _probeHealth(port, RETIRE_HEALTH_TIMEOUT_MS);
}

/**
 * Ends a holder that ps proves is this checkout's proxy but that this CTM cannot authenticate to.
 * Never throws. Never signals a pid whose ps proof fails, or a holder whose /_health says draining.
 * @param {{pid:number, port:number, reason:string,
 *   probeProcess?:(pid:number)=>{isProxy:boolean},   // instanceRecord.probeProxyProcess
 *   isProcessAlive?:(pid:number)=>boolean,           // instanceRecord.isProcessAlive
 *   fetchHealth?:(port:number)=>Promise<object|null>, // GET /_health, 1000 ms; null on failure
 *   kill?:(pid:number, sig:string)=>void,             // default process.kill
 *   sleep?:(ms:number)=>Promise<void>, now?:()=>number,
 *   exitWaitMs?:number, pollMs?:number, log?:(line:string)=>void}} args
 * @returns {Promise<{retired:true, waitedMs:number, openStreams:number|null}
 *                 | {retired:false, reason:'not_checkout_proxy'|'draining'|'signal_failed'|'exit_timeout', openStreams:number|null}>}
 */
async function retireHolder(args = {}) {
  const {
    pid,
    port,
    reason,
    probeProcess = probeProxyProcess,
    isProcessAlive = defaultIsProcessAlive,
    fetchHealth = _fetchHealth,
    kill = process.kill,
    sleep = _sleep,
    now = Date.now,
    exitWaitMs = RETIRE_EXIT_WAIT_MS,
    pollMs = RETIRE_POLL_MS,
    log = _defaultLog,
  } = args;
  try {
    // 1. The pid is a cache; `ps` is the authority. A proof that fails -- or throws -- is
    //    not a licence to signal, so it reads as `not_checkout_proxy` and the holder is left alone.
    let proof = null;
    try { proof = probeProcess(pid); } catch { proof = null; }
    if (!proof || proof.isProxy !== true) return { retired: false, reason: 'not_checkout_proxy', openStreams: null };
    // 2. A holder that is already draining is on its way out by its own choice -- it is never
    //    signalled, and it is never raced by a spawn either (the caller sees a failed retire).
    let health = null;
    try { health = await fetchHealth(port); } catch { health = null; }
    const openStreams = _openStreams(health);
    if (health && health.pid === pid && health.draining === true) return { retired: false, reason: 'draining', openStreams };
    // 2b. (REVERTED): a holder that ANSWERED this pre-kill probe for its own pid
    //     used to be KEPT here (`holder_answered`). That was withdrawn: a proxy CTM cannot authenticate to
    //     is not something to keep serving, and with item 3 in _spawnFresh our own code no longer
    //     puts a live holder into that state (it rotates the secret only when the port is free). So an
    //     answer to the probe is a diagnosis (`open_streams`), never a stay of execution: the retire runs.
    // 3. One line, before the signal: the pid, why, and the in-flight streams this retire is about to cut.
    log(`[oauth-proxy-supervisor] retiring unauthenticated holder pid=${pid} reason=${reason} open_streams=${openStreams === null ? '-' : openStreams}`);
    // 4. Anti-goal: SIGTERM, never SIGKILL. A failed signal is only `signal_failed` while the pid is
    //    still alive -- a pid that is already gone counts as retired (there is nothing left to end).
    let signalled = true;
    try { kill(pid, 'SIGTERM'); } catch { signalled = false; }
    if (!signalled && isProcessAlive(pid)) return { retired: false, reason: 'signal_failed', openStreams };
    // 5. The port stays held until the holder's own SIGTERM handler has written its exit record and
    //    exited, so the successor is spawned only once the os says this pid is gone. No kill escalation.
    const startedAt = now();
    let alive = isProcessAlive(pid);
    while (alive) {
      const elapsed = now() - startedAt;
      if (elapsed >= exitWaitMs) break;
      await sleep(Math.min(pollMs, exitWaitMs - elapsed));
      alive = isProcessAlive(pid);
    }
    const waitedMs = now() - startedAt;
    if (alive) {
      log(`[oauth-proxy-supervisor] retire failed pid=${pid} reason=exit_timeout`);
      return { retired: false, reason: 'exit_timeout', openStreams };
    }
    log(`[oauth-proxy-supervisor] retired holder pid=${pid} waited_ms=${waitedMs}`);
    return { retired: true, waitedMs, openStreams };
  } catch (err) {
    // REPORT: this function is documented never to throw -- its caller runs inside an adoption that must
    // not fail on a diagnostics path. An unexpected failure reads as a FAILED retire, so the caller keeps
    // the holder and the next start() tries again.
    process.stderr.write(`[oauth-proxy-supervisor] retire failed pid=${pid} reason=unexpected_error: ${String((err && err.message) || err).slice(0, 120)}\n`);
    return { retired: false, reason: 'signal_failed', openStreams: null };
  }
}

module.exports = { retireHolder, RETIRE_EXIT_WAIT_MS, RETIRE_POLL_MS };
