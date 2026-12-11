'use strict';

// Who holds the proxy port?
//
// Why: a CTM can boot with its `instance.json` gone while a HEALTHY proxy of the same checkout still
// holds the port. `start()` had no record, so it spawned a competitor: the fresh child overwrote the
// live proxy's `admin-secret`, died on EADDRINUSE, and every delegate call then reported
// "oauth-proxy is not running (no admin secret)" until the mess was cleared.
//
// The record is only a cache of an identity the SOCKET already knows (systemd PIDFile=/nginx).
// Nothing here asks the disk: it asks the listener, then proves by `ps` that the pid answering is THIS
// checkout's `oauth-proxy.js`, which is the one thing a pid file cannot go stale about.
//
// State-free by construction: every input is an argument, and the two effectful ones (`fetch`, the `ps`
// probe) are injectable. It lives here rather than in lib/oauth-proxy-supervisor.js because that file is
// at its frozen line ceiling (lint/file-size-freeze.json 1576).

const { PROXY_PROTOCOL, RECORD_VERSION, isCheckoutProxy, writeInstanceRecord } = require('../model-proxy/proxy-instance-record');

/** The /_health request timeout, fixed at 1000 ms. */
const PORT_HOLDER_TIMEOUT_MS = 1000;

function _errorCode(err) {
  return (err && err.cause && err.cause.code) || (err && err.code) || null;
}

/**
 * Decide the port's holder from the wire, not from a file.
 *
 * @param {{port:number, proxyScript:string, fetchImpl?:Function, probeProcess?:Function,
 *   headers?:object, timeoutMs?:number}} args
 * @returns {Promise<{state:'free'} |
 *   {state:'ours', pid:number, record:{v:number,pid:number,port:number,generation:number,protocol:string}} |
 *   {state:'foreign', pid:number|null,
 *     reason:'not_checkout_proxy'|'health_unparseable'|'health_timeout'|'protocol_mismatch'}>}
 */
async function probePortHolder({ port, proxyScript, fetchImpl = fetch, probeProcess = isCheckoutProxy, headers, timeoutMs = PORT_HOLDER_TIMEOUT_MS } = {}) {
  let resp;
  try {
    resp = await fetchImpl(`http://127.0.0.1:${port}/_health`, { headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    // A refused/reset connection is the ONLY answer that means "the port is free" -- there is
    // nothing to adopt and nothing to retire, so the caller's fresh spawn is correct.
    const code = _errorCode(err);
    if (code === 'ECONNREFUSED' || code === 'ECONNRESET') return { state: 'free' };
    // A holder that accepted the connection and then said nothing is NOT the caller's to replace; it is
    // reported as unproven, and the caller's spawn is the back-off's business, not a kill.
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) return { state: 'foreign', pid: null, reason: 'health_timeout' };
    return { state: 'foreign', pid: null, reason: 'health_unparseable' };
  }
  let body = null;
  if (resp && resp.ok) {
    try {
      body = await resp.json();
    } catch {
      // expected: a 200 that is not JSON is not an identity -- `health_unparseable` below
      body = null;
    }
  }
  // A pid is an identity only when it is a positive safe integer -- the same rule readInstanceRecord()
  // applies to a record, so `-1`, `'53746'` and `null` are simply "no identity", never a signal target.
  const pid = body && body.pid;
  if (!Number.isSafeInteger(pid) || pid < 1) return { state: 'foreign', pid: null, reason: 'health_unparseable' };
  if (body.protocol !== PROXY_PROTOCOL) return { state: 'foreign', pid, reason: 'protocol_mismatch' };
  // `ps` is the authority on whether the answering pid is THIS checkout's proxy: a tmp fixture, another
  // checkout's daemon or a recycled pid can all answer /_health with a `proxy-v1` body.
  if (!probeProcess(pid, proxyScript)) return { state: 'foreign', pid, reason: 'not_checkout_proxy' };
  const generation = Number.isSafeInteger(body.generation) && body.generation > 0 ? body.generation : 1;
  return { state: 'ours', pid, record: { v: RECORD_VERSION, pid, port, generation, protocol: body.protocol } };
}

/**
 * The async half of a RECORD-LESS start. GET `/_health` on the port
 * (1 s):
 *   - `ours` -> rebuild the record from the listener's own answer and hand it to the caller's
 *     `finishAdoption` (secret probe, compatibility, handoff, liveness, ps-proven reject). No new kill site.
 *   - `free`/`foreign` -> `spawnFresh()`, as today (a foreign holder is reported once per pid, never
 *     signalled -- anti-goals).
 * `isCurrent(seq)` is re-checked after every await: a stop() or a newer start() supersedes this attempt.
 *
 * Moved out of lib/oauth-proxy-supervisor.js, which is at its frozen ceiling: every input is an
 * argument and the three effects the move needs -- write the record, log, spawn -- are the caller's, so
 * nothing here reads that module's state.
 *
 * @param {{port:number, dataDir:string, seq:number, reason:string, proxyScript:string, headers?:object,
 *   probeProcess?:Function, fetchImpl?:Function, isCurrent:(seq:number)=>boolean,
 *   spawnFresh:()=>void|Promise<void>, finishAdoption:Function, notAdoptablePids:Set<number|null>}} args
 */
async function adoptPortHolder({
  port, dataDir, seq, reason, proxyScript, headers, probeProcess, fetchImpl,
  isCurrent, spawnFresh, finishAdoption, notAdoptablePids,
}) {
  const holder = await probePortHolder({
    port,
    proxyScript,
    headers,
    fetchImpl,
    // Explicit delegation rather than probePortHolder's module-level default: the ps proof is then the
    // SAME function the record path resolves, so a caller (or a test) can substitute it in one place.
    probeProcess: probeProcess || ((pid, script) => isCheckoutProxy(pid, script)),
  });
  if (!isCurrent(seq)) return;
  if (holder.state === 'ours') {
    writeInstanceRecord({ dataDir, record: holder.record });
    process.stderr.write(`[oauth-proxy-supervisor] adopting port holder pid=${holder.pid} generation=${holder.record.generation} reason=${reason}\n`);
    return finishAdoption({ port, dataDir, record: holder.record, seq });
  }
  if (holder.state === 'foreign' && !notAdoptablePids.has(holder.pid)) {
    notAdoptablePids.add(holder.pid);
    process.stderr.write(`[oauth-proxy-supervisor] port holder not adoptable pid=${holder.pid === null ? '-' : holder.pid} reason=${holder.reason}\n`);
  }
  if (!isCurrent(seq)) return;
  return spawnFresh();
}

/**
 * The guard `_spawnFresh` runs BEFORE it rotates the admin secret. The port is
 * asked first, exactly as the record-less path asks it, so a LIVE holder of this checkout is adopted in
 * place instead of having its credential overwritten by a competitor that then dies on EADDRINUSE. A
 * spawn whose child never reached `listen` can leave a rotated secret the live holder did not know AND no
 * record, so the next boot reads `record_missing` -> `admin_rejected` -> retires a healthy proxy and
 * cuts its open streams.
 *
 * `retiredPid` is a holder THIS start() has already proved dead and ended, so a stale answer naming it is
 * not a live holder (and re-adopting the holder we just retired would loop). The record is written and the
 * refusal logged HERE, exactly as adoptPortHolder does, so the caller's only job is the module state a
 * state-free module cannot touch.
 *
 * @param {{port:number, dataDir:string, proxyScript:string, headers?:object,
 *   probeProcess:(pid:number, script:string)=>boolean, retiredPid?:number|null, fetchImpl?:Function,
 *   timeoutMs?:number, writeRecord?:Function}} args
 * @returns {Promise<object|null>} the record of the live holder to adopt, or null when the spawn may rotate
 *   the secret (the port is free, or its holder is not ours).
 */
async function refuseSpawnOnLiveHolder({
  port, dataDir, proxyScript, headers, probeProcess, retiredPid = null, fetchImpl, timeoutMs,
  writeRecord = writeInstanceRecord,
}) {
  const holder = await probePortHolder({
    port, proxyScript, headers, fetchImpl, timeoutMs,
    probeProcess: (pid, script) => pid !== retiredPid && probeProcess(pid, script),
  });
  if (holder.state !== 'ours') return null;
  writeRecord({ dataDir, record: holder.record });
  process.stderr.write(`[oauth-proxy-supervisor] spawn refused pid=${holder.pid} port=${port} reason=spawn_refused_live_holder\n`);
  return holder.record;
}

module.exports = { probePortHolder, adoptPortHolder, refuseSpawnOnLiveHolder, PORT_HOLDER_TIMEOUT_MS };
