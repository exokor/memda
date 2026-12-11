'use strict';

/**
 * Lifecycle manager for the localhost OAuth-proxy child process.
 *
 * The proxy code lives in packages/ctm/oauth-proxy.js. This module:
 *   - Spawns it as a child node process (`node oauth-proxy.js`) on demand.
 *   - Polls the child's /_health endpoint to surface live status.
 *   - Stops the child cleanly on stop() or CTM shutdown.
 *   - Hands the child a per-spawn admin secret over stdin, then
 *     pushes the provider route table and mints/extends/revokes per-launch
 *     worker tokens over the admin channel.
 *
 * Why a child process: keeps the proxy isolated from CTM's main loop, so a
 * crash or hang in upstream Anthropic doesn't take down the workbench. Also
 * lets us bind/unbind cleanly without juggling http server lifetimes inside
 * the request handler.
 */

const path = require('node:path');
const crypto = require('node:crypto'); const { onShutdownRequest, requestShutdown, killTree, supportsGracefulSignal } = require('@memda/shared/platform/process-tree.js'); // the stop request and the tree stop; merged onto this require because the file sits at its frozen line ceiling (same practice as the stream-accounting line below).
let spawn = require('node:child_process').spawn; // test seam: _setSpawnForTest swaps this launcher for a recording fake; production never does.
const { resolveRealNode } = require('./real-node');
const { getDataDir } = require('./data-dir');
const { logLeadRevoke } = require('./model-proxy/lead-revoke-log'); const { rememberUndeliveredRevocation, relayUndeliveredRevocations } = require('./model-proxy/tokens'); // the revoke line, merged onto this require because the file sits at its frozen line ceiling; same merge for the relay of revokes no child could be told about.
const instanceRecord = require('./model-proxy/proxy-instance-record');
const { hostRuntimeCompatibilityDecision } = require('./host-runtime-compatibility');
const { hashClosureFiles } = require('./host-closure-hash');
const { HANDOFF_READY_DEADLINE_MS } = require('./model-proxy/handoff');
const memdaClient = require('./memda-client');
// The back-off ladder (restart-backoff), the lead-token registration contract (lead-token-contract) and the
// admin route/token projections (admin-route-contract) were moved VERBATIM into
// lib/oauth-proxy-supervisor/*.js -- this file is at its frozen line ceiling (precedent:
// lib/cloudflare-setup.js -> lib/cloudflare-setup/local.js). Every name they define is re-exported below
// under the same name, so no caller or test changes.
const { LEAD_RESTART_MIN_INTERVAL_MS, PROXY_RESTART_MAX_DELAY_MS, PROXY_RESTART_RESET_AFTER_MS, _restartDelayMs } = require('./oauth-proxy-supervisor/restart-backoff');
const { _safeLeadDeploymentId, _leadTokenSuffix, _leadEntryKey, _normalizeLeadRegistration } = require('./oauth-proxy-supervisor/lead-token-contract');
const { ProxyAdminError, _rowToAdminRoute, _fetchProviderRoutes, listWorkerRoutes, workerTokenAdminBody } = require('./oauth-proxy-supervisor/admin-route-contract');
// The adopt-skip / unlink stderr lines and the stop custody rule. Moved out
// for the same frozen-ceiling reason as the three modules above; every name is used exactly as before.
const { logAdoptSkip, logUnlink, logStopLeftRecord, stopAdopted } = require('./oauth-proxy-supervisor/stop-custody'); const { childEnvFor, writeChildSecrets, readIncomingExitRecord, clearExitRecord, _startScopeMove, logRotatedSecret, logFailedSpawn } = require('./oauth-proxy-supervisor/spawn-custody'); // The fresh spawn's env, its stdin secrets, the incoming exit record (+ the stop path's `clearExitRecord`), the scope move and the two stderr lines, moved out for the same frozen-ceiling reason.
// The port-holder probe and the control-channel identity probes. Both moved out
// for the same frozen-ceiling reason; every name is used exactly as before (or newly wired below).
const { probePortHolder, adoptPortHolder, refuseSpawnOnLiveHolder } = require('./oauth-proxy-supervisor/port-holder');
const { CONTROL_HEADERS, ADMIN_HEADER, _releaseControlResponse, _controlHealth, _probeHealth, _probeAdminSecret, proxyRestartOutcome } = require('./oauth-proxy-supervisor/health-identity');
// Ending a ps-proven holder this CTM cannot authenticate to. Same frozen ceiling.
const { retireHolder } = require('./oauth-proxy-supervisor/retire-holder');
// Retry the replay's route push until it succeeds.
const { pushRoutesWithRetry } = require('./oauth-proxy-supervisor/route-push-retry');

const PROXY_SCRIPT = path.resolve(__dirname, '..', 'oauth-proxy.js');
const DEFAULT_PORT = parseInt(process.env.OAUTH_PROXY_PORT || '3459', 10);
// The proxy's own identity protocol and floor. A proxy that reports a different floor is not
// adoptable at all (hostRuntimeCompatibilityDecision), which is what makes a successor safe to run
// beside its predecessor.
const PROXY_PROTOCOL = instanceRecord.PROXY_PROTOCOL;
const PROXY_FLOOR_VERSION = instanceRecord.PROXY_FLOOR_VERSION;
// hostRuntimeCompatibilityDecision() compares protocol VERSIONS numerically (its canonical caller passes
// host-registry's integer protocol), while /_health reports the wire NAME. The name is mapped to the
// version it names here, so an identical proxy answers 'compatible' rather than the 'upgrade-pending' a
// NaN-to-NaN comparison would produce for every restart -- which would schedule a handoff each time.
const PROXY_PROTOCOL_VERSION = 1;

let _child = null;
let _startedAt = null;
let _lastError = null;
let _shutdownRegistered = false;

// CTM-side registry of lead tokens it has
// minted. Module memory ONLY. Survives a proxy restart: start replays every
// entry so the SAME token keeps authorizing against the new child.
// Map<token, { ctmSessionId, aliases }>.
const _leadTokens = new Map();
// Lead tokens whose registry entry was deleted but whose admin DELETE did not
// land (proxy was up, the request failed). The proxy still authorizes them, so
// they must be retried until the delete succeeds; the reaper runs on the next
// register/revoke/replay. A dead child drops its whole in-memory token table
// so the exit handler clears this set.
const _pendingLeadRevokes = new Set(); const _undeliveredLeadRevokes = new Map(); // `token -> expiresAtMS` for lead revokes NO child could be told about (proxy was down); bounded, relayed by _flushPendingLeadRevokes.
let _lastLeadAutoRestartAt = 0;
// Consecutive UNREQUESTED deaths since the last reset. Incremented on every one of them, zeroed by the
// reset window above and by _resetForTest. Module memory only.
let _restartFailures = 0;
// The ONE deferred retry. A second death while it is armed never arms a second timer; stop, a
// start that really spawns or adopts (not an `alreadyRunning` answer) and _resetForTest clear it.
let _deferredRestartTimer = null;
// When that armed retry is due, so an admin call made while the port is held by a foreign
// pid can say how long the caller has to wait. Null whenever no retry is armed.
let _deferredRestartDueAt = null;
// When the proxy this module currently OWNS began -- its spawn time, or the adoption/handoff
// time of a survivor it took over. Death-time arithmetic against it is what tells "a flapping proxy"
// apart from "one crash after a long, healthy run".
let _ownedSince = null;
// The pid PROVEN listening (_pollHealth's owned-pid success) -- the exit handler's only proof.
let _listenedPid = null;
let _ownedPort = null; // The port the OWNED proxy listens on; only that port's /_health is pid-checked.
let _handoffSuccessorPid = null; // The successor a 202 handoff named; its /_health counts as ours.
// The pid of the last foreign listener that answered /_health where OURS should have
// and the pids already reported. One stderr line per distinct pid, so a 100 ms poll loop cannot turn
// one outage into hundreds of lines. Module memory only; this is the diagnostic.
let _lastForeignHealthPid = null;
const _foreignHealthPidsSeen = new Set();
// The foreign port holders already reported as not adoptable. One line per distinct pid
// so a lead launch's repeated start cannot turn one held port into a wall of identical lines.
const _portHolderNotAdoptable = new Set();

/** Drop the ONE armed retry, if any. */
function _clearDeferredRestart() {
  if (_deferredRestartTimer) clearTimeout(_deferredRestartTimer);
  _deferredRestartTimer = null;
  _deferredRestartDueAt = null;
}

/**
 * A poll of /_health was answered by a pid this module does not own, or by no parsable
 * pid at all. A non-integer answer is not evidence about anything, so it is recorded nowhere and
 * logged nowhere; a real foreign pid is remembered in module state and written once.
 */
function _noteForeignHealth(pid, expected, port) {
  if (!Number.isSafeInteger(pid)) return;
  _lastForeignHealthPid = pid;
  if (_foreignHealthPidsSeen.has(pid)) return;
  _foreignHealthPidsSeen.add(pid);
  process.stderr.write(`[oauth-proxy-supervisor] health answered by foreign pid=${pid} expected=${expected} port=${port}\n`);
}
// How often CTM asks whether the ADOPTED proxy is still there. It is
// LEAD_RESTART_MIN_INTERVAL_MS by value ON PURPOSE: a probe that found a death
// faster than the restart rate limit could only be answered by the deferred
// retry in _onProxyGone, so probing faster would buy nothing but wakeups.
const PROXY_LIVENESS_MS = 10_000;
// The signal name a probe-found death carries into _onProxyGone(). It is not a
// real signal: it is what makes an adopted death "unexpected" to the ONE
// recovery branch below, exactly as a SIGKILL of a spawned child is.
const ADOPTED_PID_GONE = 'ADOPTED_PID_GONE';
// The armed probe, or null. Module memory only: it is a live timer, and it is
// dropped on stop/_resetForTest and whenever the mode leaves 'child'/'adopted'.
let _livenessTimer = null;
// test seam: the cadence a test can shrink, so the 10 s bound is not a
// 10 s test. Production never writes it.
let _livenessProbeMs = PROXY_LIVENESS_MS;
// Set by stop() right before it kills the child, cleared by the child's 'exit'
// handler. A graceful stop must never trigger the lead-token auto-restart.
let _stopping = false;
// Whether the last heartbeat renewal failed. Module memory only, so one stderr line marks each
// transition (ok->failed, failed->ok) rather than one per tick. Reset by _onProxyGone/stop/_resetForTest.
let _heartbeatFailing = false;

// CTM-side mirror of the proxy's pick table. CTM pushes the full table
// on every delegate-pick mutation; start replays it into a fresh child so the same
// swap keeps working after a proxy restart. Module memory ONLY.
let _leadWorkerPicks = [], _leadWorkerCleared = [];

// The per-spawn admin secret. Module memory ONLY — never logged, never
// returned from status, never persisted. A fresh secret is generated every
// spawn (start) and cleared on stop/exit so a stale secret from a prior
// child can never authenticate against a new one (or vice versa).
let _adminSecret = null;
// The data directory the LIVE child was actually started with — resolved once, at
// spawn time, and never re-derived from a changing environment afterwards. Every caller that starts the
// proxy today (server boot, lead preparation, adoption, worker creation, continuations) reaches
// start() without a dataDir, and the authority behind the native mTLS transport lives under exactly
// this directory; a child booted from a different one would fail closed on the listener. So start()
// resolves the directory ONCE (explicit argument, else lib/data-dir.resolve) and pins it into the
// child's environment, and a request for a DIFFERENT directory while a child is running is refused
// rather than silently retargeted by an implicit restart.
let _activeChildDataDir = null;
// The last-exit record read by the most recent start, or null when the previous exit
// left none. Module memory only, and consumed by lastRestartOutcome for the restore_complete row.
let _lastExitRecord = null;
// The branch the most recent adoption/spawn decision took, reported as
// `adoption.proxy.reason` by lastRestartOutcome. An ADOPTED proxy derives its own reason from
// `_adopted.decision`, so this only ever names a spawn ("retired_foreign" | "spawn_refused_live_holder" |
// a retire failure reason). Module memory only; cleared whenever a start() begins a fresh decision.
let _lastProxyReason = null;
// The in-flight read+clear of that record; a test awaits it before asserting lastRestartOutcome().
let _exitRecordLoad = Promise.resolve();

// Which identity this module is holding. 'child' = a proxy THIS CTM spawned (the only mode that
// owns a process handle); 'adopting'/'adopted' = a surviving proxy found through its instance record
// which CTM did not spawn and therefore only ever signals by ps-verified pid; 'stopped' = nothing.
let _mode = 'stopped';
let _adopted = null;
// The in-flight adoption decision (record → ps → /_health → secret → compatibility). waitForHealth()
// awaits it, because every caller already follows start() with waitForHealth().
let _adoptionPromise = null;
// Adoption attempt sequence: stop() and a newer start() bump it, so a probe that lands afterwards cannot
// adopt a proxy CTM has already given up on (or spawn a second child beside a fresh one).
let _adoptionSeq = 0;

function _ownedPid() {
  if (_mode === 'child') return _child ? _child.pid : null;
  return _adopted ? _adopted.pid : null;
}

function _ensureShutdownHook({ platform = process.platform } = {}) {
  if (_shutdownRegistered) return;
  _shutdownRegistered = true;
  // A CTM exit or SIGTERM is a RECONNECT for the proxy, never a stop -- the
  // surviving proxy is adopted by the next CTM, so its in-flight streams are never cut. SIGINT
  // is the one verb an operator expects to stop everything: it reaches a foreground `node server.js`
  // and the primary under launchd never receives one. stop knows both identities (a child this CTM
  // spawned, or a survivor it adopted) and also reaps the record and secret, so Ctrl-C leaves nothing
  // for the next boot to adopt.
  const stopOnExit = () => {
    try { stop(); } catch { /* expected: the process is exiting; a failed signal changes nothing */ }
  };
  // POSIX keeps this module's own per-instance SIGINT byte-for-byte; win32 gets the seam's IPC stop.
  if (supportsGracefulSignal({ platform })) process.on('SIGINT', stopOnExit); else onShutdownRequest(stopOnExit, { signals: ['SIGINT'] });
}

function isRunning() {
  if (_mode === 'child') return !!(_child && !_child.killed && _child.exitCode === null);
  return _mode === 'adopted' || _mode === 'adopting';
}

// ── one liveness timer in BOTH modes ────────────────────────
// A proxy THIS CTM spawned reports its own death: the child handle has an 'exit' event. An ADOPTED proxy
// has no handle -- it is somebody else's process that outlived the CTM that started it -- so nothing but
// CTM's own probe can notice the pid going away. was adopted-only; arms the SAME single timer in
// both modes. Every tick is one authenticated admin read, and that read is what renews the proxy's own
// linger lease: the adopted tick ALSO
// checks the pid first, and the child tick does not need to (its 'exit' event already owns that). Recovery
// on the other side is the same _onProxyGone handler and the same one rate-limited restart.

function _clearLivenessProbe() {
  if (_livenessTimer) clearTimeout(_livenessTimer);
  _livenessTimer = null;
}

/** test seam: shrink the probe cadence. Pass null (or anything not a positive integer) to restore. */
function _setLivenessProbeMsForTest(ms) {
  _livenessProbeMs = Number.isSafeInteger(ms) && ms > 0 ? ms : PROXY_LIVENESS_MS;
}

/**
 * Does `owner` -- the identity captured when the timer was armed -- still own this module? A
 * stop, a fresh spawn or a newer adoption reassigns the state, and the stale tick must then do nothing.
 */
function _ownsProbe(owner) {
  return (_mode === 'child' && _child === owner) || (_mode === 'adopted' && _adopted === owner);
}

/**
 * Arm the ONE probe for the proxy currently owned -- the spawned child in 'child' mode, the
 * adopted proxy in 'adopted' mode. Re-arming replaces the timer, so a call after a handoff watches
 * the SUCCESSOR's pid and not the predecessor's. No owner means no timer at all.
 */
function _armLivenessProbe({ port, dataDir }) {
  _clearLivenessProbe();
  const owner = _mode === 'child' ? _child : (_mode === 'adopted' ? _adopted : null);
  if (!owner) return;
  _livenessTimer = setTimeout(async () => {
    _livenessTimer = null;
    // Re-checked at fire time: a stop, a fresh spawn or a newer adoption owns the state now.
    if (!_ownsProbe(owner)) return;
    // Only the ADOPTED identity needs a pid check -- it is the one process nothing else reports on.
    if (_mode === 'adopted' && !instanceRecord.isProcessAlive(_adopted.pid)) {
      _onProxyGone({ code: null, signal: ADOPTED_PID_GONE, port, dataDir });
      return;
    }
    const pid = _ownedPid();
    // The authenticated admin read IS the lease renewal; a failed read is reported, never fatal.
    const ok = _adminSecret ? await _probeAdminSecretImpl({ port, secret: _adminSecret }) : false;
    _noteHeartbeat({ ok, pid });
    if (_ownsProbe(owner)) _armLivenessProbe({ port, dataDir });
  }, _livenessProbeMs);
  // A probe is never a reason for CTM to stay alive.
  _livenessTimer.unref();
}

/**
 * Report a heartbeat that stopped being answered, and one that started again -- each on its own
 * transition only, so a long outage is one line and not one per tick. A failed renewal is NOT a death
 * verdict: death is the child 'exit' event, or the adopted pid check above.
 */
function _noteHeartbeat({ ok, pid }) {
  if (ok) {
    if (!_heartbeatFailing) return;
    _heartbeatFailing = false;
    process.stderr.write(`[oauth-proxy-supervisor] proxy heartbeat recovered pid=${pid}\n`);
    return;
  }
  if (_heartbeatFailing) return;
  _heartbeatFailing = true;
  process.stderr.write(`[oauth-proxy-supervisor] proxy heartbeat failed pid=${pid}\n`);
}

/**
 * An admin call that cannot reach an ADOPTED proxy is the cheapest probe there is -- run the same
 * test the timer runs, so a dead proxy is noticed now instead of on the next tick. Only the two codes that
 * mean "the process is not serving" count; a timeout is not evidence of death.
 */
function _probeAdoptedAfterAdminFailure({ port, err }) {
  const code = (err && err.cause && err.cause.code) || (err && err.code);
  if (code !== 'ECONNREFUSED' && code !== 'ECONNRESET') return;
  if (_mode !== 'adopted' || !_adopted) return;
  // Without the directory the record on disk belongs to, the recovery below cannot reap it and a restart
  // would target the wrong root -- so the probe stays silent rather than acting on a guess.
  if (!_activeChildDataDir) return;
  if (instanceRecord.isProcessAlive(_adopted.pid)) return;
  _onProxyGone({ code: null, signal: ADOPTED_PID_GONE, port, dataDir: _activeChildDataDir });
}

/**
 * / + the proxy's own restart outcome, as the restore_complete
 * ledger row reports it (`adoption.proxy`), including the `reason` branch. The shape is built beside the
 * identity probes (health-identity.js::proxyRestartOutcome) because this file is at its frozen
 * 1576-line ceiling; this wrapper just reads the module state it names. Only a DECIDED adoption is
 * reported as one: while the decision is in flight the fallback may still be a spawn.
 */
function lastRestartOutcome() {
  const adopted = _adopted && _mode === 'adopted' ? _adopted : null;
  return proxyRestartOutcome({
    adopted,
    spawnReason: _lastProxyReason,
    runningPid: isRunning() ? _ownedPid() : null,
    exitRecord: _lastExitRecord,
  });
}

function start({ port = DEFAULT_PORT, dataDir } = {}) {
  // Resolved BEFORE the already-running check, so a mismatch is a decision rather than an accident.
  const resolvedDataDir = typeof dataDir === 'string' && dataDir.trim() ? path.resolve(dataDir) : getDataDir();
  if (isRunning()) {
    if (_activeChildDataDir && _activeChildDataDir !== resolvedDataDir) {
      // No implicit restart: the running child owns its directory (and any mounted authority, tokens and
      // worker budgets that came with it). The caller must stop it explicitly.
      return { ok: false, running: true, port, pid: _ownedPid(), reason: 'data_dir_mismatch' };
    }
    // "cleared by a start that returns ok" -- a proxy is running, so an armed retry has
    // nothing left to do, and status must not report a retry pending behind a live proxy.
    _clearDeferredRestart();
    return { ok: true, running: true, port, pid: _ownedPid(), alreadyRunning: true };
  }
  _ensureShutdownHook();
  _lastError = null;
  // This start is making a new decision, so the previous one's reason must not
  // be reported as this one's; _finishAdoption/_spawnFresh set the new value before they conclude.
  _lastProxyReason = null;
  // ADOPT BEFORE SPAWN, on the boot path and on the crash-recovery path alike. A
  // record that names a live, ps-verified proxy on THIS port and in THIS data directory is the previous
  // process answering; it is taken over instead of being replaced (and its in-flight streams are never
  // cut). Anything else -- a dead pid, another port, a foreign process that reused the pid -- is stale
  // truth and is removed before the fresh spawn below. The decision itself is synchronous because six
  // callers and the boot log read start's return value; only the HTTP half is asynchronous.
  const record = instanceRecord.readInstanceRecord({ dataDir: resolvedDataDir });
  // Probed ONCE, and only for a record that names this port, so the reason line below can
  // carry the ps verdict (`psMs`/`error`) that produced it instead of the boolean `isProxyProcess` hid.
  const probe = record && record.port === port ? instanceRecord.probeProxyProcess(record.pid) : null;
  if (probe && probe.isProxy) {
    _mode = 'adopting';
    _ownedPort = port;
    _handoffSuccessorPid = null;
    _adopted = { pid: record.pid, generation: record.generation, closureHash: null, decision: null };
    _adminSecret = null;
    _activeChildDataDir = resolvedDataDir;
    _stopping = false;
    // This start is really taking a proxy over, so a retry armed by an earlier death
    // has nothing left to do.
    _clearDeferredRestart();
    const seq = (_adoptionSeq += 1);
    _adoptionPromise = _finishAdoption({ port, dataDir: resolvedDataDir, record, seq });
    return { ok: true, running: true, port, pid: record.pid, mode: 'adopting' };
  }
  // EVERY start that does not adopt says exactly why, in one line, before
  // the fresh spawn -- including the ps failure that used to be indistinguishable from "another process".
  // `record_unparseable` is not a reason here: readInstanceRecord has already unlinked it and returned null.
  const skipReason = !record ? 'record_missing' : (record.port !== port ? 'record_port_mismatch' : 'record_pid_not_proxy');
  logAdoptSkip(skipReason, { pid: record && record.pid, port, psMs: probe && probe.psMs, psError: probe && probe.error });
  if (record) {
    logUnlink('start', record.pid);
    instanceRecord.unlinkInstanceRecord({ dataDir: resolvedDataDir });
  }
  // No adoptable RECORD -- the record is only a cache, so the LISTENER is
  // asked next and decides, whether or not an admin secret is on disk. Spawning here is what overwrote a
  // live holder's secret and produced a storm of EADDRINUSE children.
  _mode = 'adopting';
  _ownedPort = port;
  _adopted = null;
  _activeChildDataDir = resolvedDataDir;
  _clearDeferredRestart();
  const seq = (_adoptionSeq += 1);
  _adoptionPromise = adoptPortHolder({
    port, dataDir: resolvedDataDir, seq, reason: skipReason, proxyScript: PROXY_SCRIPT, headers: CONTROL_HEADERS,
    probeProcess: (pid, script) => instanceRecord.isCheckoutProxy(pid, script), // The ps proof
    isCurrent: (attempt) => attempt === _adoptionSeq,
    spawnFresh: () => _spawnFresh({ port, resolvedDataDir }),
    finishAdoption: _finishAdoption, notAdoptablePids: _portHolderNotAdoptable,
  }).catch((err) => { // REPORT, then spawn
    process.stderr.write(`[oauth-proxy-supervisor] port-holder adoption failed: ${String(err && err.message || err).slice(0, 200)}\n`);
    if (seq === _adoptionSeq) _spawnFresh({ port, resolvedDataDir }); });
  return { ok: true, running: true, port, pid: null, mode: 'adopting' };
}

/**
 * The asynchronous half of an adoption -- the secret read, the two loopback probes and the
 * compatibility verdict. On success the proxy keeps running under this CTM; on any failure the record is
 * reaped and the caller's start falls through to a fresh spawn, so the next isRunning/waitForHealth
 * sees a child. adopts an `upgrade-pending` proxy and leaves it running: the handoff that would
 * replace it is.
 */
async function _finishAdoption({ port, dataDir, record, seq }) {
  // The pid of a rejected holder that outlived its retire window, if any. Set on that branch only.
  let heldPid = null;
  // The pid this adoption RETIRED. `_spawnFresh` will not adopt it back from a
  // stale wire answer -- a holder this start has already ended is never a live holder to be protected.
  let retiredPid = null;
  try {
    const secret = instanceRecord.readAdminSecret({ dataDir });
    const health = secret ? await _probeHealth(port) : null;
    const authed = secret ? await _probeAdminSecret({ port, secret }) : false;
    // A secret the holder REJECTED, while it did answer /_health for this very pid, is
    // `admin_rejected` -- the proxy did answer, and saying otherwise misreports the state.
    // An /_health read that simply FAILED (`health === null`) is NOT
    // `proxy_not_answering`. Identity was proven by process inspection BEFORE this probe -- start's ps
    // proof, or the port-holder probe's isCheckoutProxy -- so the unread probe is `proxy_unconfirmed`
    // it is ADOPTED with its record kept, and its health re-established by the post-adoption liveness
    // probe (_armLivenessProbe -> _probeAdminSecretImpl -> _noteHeartbeat), never by retiring it. A holder that did not prove
    // our identity keeps the old `proxy_not_answering` refusal (identity unproven never reaches here).
    const unconfirmed = !!secret && health === null;
    const rejected = !secret ? 'admin_secret_missing'
      : (unconfirmed ? 'proxy_unconfirmed'
        : (health.pid === record.pid && !authed ? 'admin_rejected' : 'proxy_not_answering'));
    const decision = health && authed && health.pid === record.pid
      ? hostRuntimeCompatibilityDecision({
        expectedProtocol: PROXY_PROTOCOL_VERSION,
        actualProtocol: health.protocol === PROXY_PROTOCOL ? PROXY_PROTOCOL_VERSION : 0,
        expectedFloor: PROXY_FLOOR_VERSION,
        actualFloor: health.floor_version,
        diskClosureHash: _hashClosureFiles(health.closure_files),
        hostClosureHash: health.closure_hash,
      })
      : { compatible: unconfirmed, reason: rejected };
    if (seq !== _adoptionSeq) return; // a stop() or a newer start() superseded this attempt
    if (decision.compatible) {
      _mode = 'adopted';
      _adopted = { pid: record.pid, generation: record.generation, closureHash: health ? health.closure_hash : null, decision: decision.reason };
      _adminSecret = secret;
      _activeChildDataDir = dataDir;
      // The moment this proxy became OURS. A death a full reset window later is not one
      // more failure in a crash loop; it is one crash after a long, healthy run.
      _ownedSince = Date.now();
      // This adoption made the port OURS, so a foreign holder seen by an earlier poll is
      // no longer the explanation for anything.
      _lastForeignHealthPid = null;
      _foreignHealthPidsSeen.clear();
      // The previous proxy did not exit, so there is no previous exit to report -- and a
      // last-exit.json left behind by some earlier stop must not be attributed to this restart.
      _lastExitRecord = null;
      _exitRecordLoad = Promise.resolve();
      // step 7: replay into the adopted proxy exactly as the fresh-spawn path does; the token
      // registry and the pick table live in CTM, the adopted proxy's own table survived with it.
      await _replayLeadTokens({ port });
      process.stderr.write(`[oauth-proxy-supervisor] adopted proxy pid=${record.pid} generation=${record.generation} decision=${decision.reason}\n`);
      // `upgrade-pending` means the proxy answering on the wire is not the code on disk
      // so it is asked ONCE to hand its listening sockets and its memory-only state to a successor it
      // spawns from that disk. Adopting first (above) is what makes a refusal harmless: the adopted
      // proxy keeps serving, and the next restart asks again.
      if (decision.reason === 'upgrade-pending') { instanceRecord.ensureClientSecret({ dataDir }); await _performUpgradeHandoff({ port }); } // A pre-secret predecessor hands over no client secret
      // LAST: after the handoff above, `_adopted.pid` is the SUCCESSOR's, which is the process
      // that will be answering from here on. Nothing before this point may probe -- the adoption is not
      // decided yet (and _pollHealth, never waitForHealth, is what the steps above may await).
      _armLivenessProbe({ port, dataDir });
      return;
    }
    // Rejected: reap the record. The pid is signalled ONLY when ps proved it is this proxy -- a language
    // runtime is free to hand a dead proxy's pid to an unrelated process, and that process is not ours.
    process.stderr.write(`[oauth-proxy-supervisor] proxy record rejected: ${decision.reason}\n`);
    logUnlink('finishAdoption', record.pid);
    instanceRecord.unlinkInstanceRecord({ dataDir });
    const retire = await retireHolder({
      pid: record.pid, port, reason: decision.reason,
      probeProcess: instanceRecord.probeProxyProcess,
      isProcessAlive: instanceRecord.isProcessAlive,
    });
    if (seq !== _adoptionSeq) return;
    // Name the branch for the ledger. `retired_foreign` means a ps-proven holder
    // this CTM could not authenticate to was ended; the other values are the retire's own failure reasons.
    _lastProxyReason = retire.retired ? 'retired_foreign' : retire.reason;
    // A holder this start ended is named so the fallback spawn below never
    // mistakes a stale wire answer for a live holder it must protect.
    if (retire.retired) retiredPid = record.pid;
    // A holder that outlived the retire window is NOT spawned over. Its pid is kept so a
    // caller gets proxy_port_held, and a later start re-probes and retires it again.
    if (!retire.retired && instanceRecord.isProcessAlive(record.pid)) heldPid = record.pid;
  } catch (err) {
    // REPORT: an adoption that throws is refused like any other; the spawn below is the fallback.
    process.stderr.write(`[oauth-proxy-supervisor] adoption failed: ${String(err && err.message || err).slice(0, 200)}\n`);
    _lastProxyReason = 'adoption_failed';
    logUnlink('finishAdoption', record.pid);
    instanceRecord.unlinkInstanceRecord({ dataDir });
  }
  if (seq !== _adoptionSeq) return;
  _mode = 'stopped';
  _adopted = null;
  _adminSecret = null;
  _activeChildDataDir = null;
  _adoptionPromise = null;
  if (heldPid !== null) { _lastForeignHealthPid = heldPid; return; } // Stopped, and named for the caller
  await _spawnFresh({ port, resolvedDataDir: dataDir, retiredPid });
}

/**
 * The ONE handoff a `upgrade-pending` adoption schedules. On 202 the module
 * switches to the successor's identity and replays CTM's lead registry and pick table into it exactly as
 * the fresh-spawn path does (idempotent: the rows that survived with the predecessor are re-registered
 * verbatim). A refusal or a throw is REPORTED and the adopted proxy is kept -- it still serves, and there
 * is nothing here worth failing a boot over.
 */
async function _performUpgradeHandoff({ port }) {
  let handed = null;
  try {
    handed = await requestHandoff({ port, reason: 'upgrade-pending' });
  } catch (err) {
    // REPORT: the old proxy is still serving; the next restart asks again.
    const refusal = String((err && err.reason) || (err && err.message) || err).slice(0, 200);
    process.stderr.write(`[oauth-proxy-supervisor] proxy handoff refused: ${refusal}\n`);
    return;
  }
  // The 202 names the successor the PREDECESSOR proved it was waiting for, and only the
  // process answering on the wire may be published as this adoption's identity or replayed into. A probe that
  // names anybody else -- the draining predecessor still answering a connection it accepted before the handoff
  // or a foreign listener that took the port -- is a bounded refusal. Nothing is thrown or killed: a throw here
  // would fall through _finishAdoption's catch into a fresh spawn over a successor already serving this port.
  const successorHealth = await _probeHealth(port);
  if (!successorHealth || successorHealth.pid !== handed.successorPid) {
    const answeringPid = successorHealth && Number.isSafeInteger(successorHealth.pid) ? successorHealth.pid : null;
    // The TYPED refusal is `_adopted.decision` plus the line below: `_finishAdoption` is the only caller and
    // ignores a return value, so nothing is returned that could be mistaken for success. The acknowledged
    // successor is still named TRUTHFULLY (it is the process the predecessor handed its sockets to, and the one
    // the liveness probe must watch), but no closure identity is published, no replay is attempted, no retry is
    // scheduled, and no handoff timing is reported (a null handoffMs reads as an adoption, never a handoff).
    // Fail-closed: the adopted proxy keeps serving, and nothing is killed or spawned over it.
    _adopted = {
      ..._adopted, pid: handed.successorPid, generation: handed.generation, handoffMs: null,
      decision: 'upgrade-pending-unverified', closureHash: null,
    };
    process.stderr.write('[oauth-proxy-supervisor] proxy handoff unverified: successor_identity_mismatch'
      + ` expected_pid=${handed.successorPid} answering_pid=${answeringPid === null ? 'none' : answeringPid}\n`);
    return;
  }
  // The successor loaded the code on disk, so the predecessor's closure hash is no longer this adoption's
  // identity: status and the restore_complete row must describe the process now answering. (
  // status could otherwise report the predecessor's hash after a handoff while /_health had the new one.)
  _adopted = {
    ..._adopted,
    pid: handed.successorPid,
    generation: handed.generation,
    handoffMs: handed.handoffMs,
    decision: 'upgrade-pending',
    closureHash: successorHealth.closure_hash || null,
  };
  // The successor starts with the token table the predecessor handed over PLUS whatever CTM replays; the
  // replay is the same idempotent call the fresh-spawn path makes, so a token cannot be double-registered.
  // Its ROUTE and PICK tables, though, start EMPTY (rows 4-5: both are CTM's, and the handoff
  // carries only the state that has no other authority), so `successor:true` pushes them even when CTM
  // holds no lead token at all -- the carried-over tokens would otherwise 404 on `unknown route alias`
  // until the next provider save happened to re-push.
  await _replayLeadTokens({ port, successor: true });
  process.stderr.write(`[oauth-proxy-supervisor] proxy handoff generation=${handed.generation} successorPid=${handed.successorPid} handoffMs=${handed.handoffMs}\n`);
}

async function _spawnFresh({ port, resolvedDataDir, retiredPid = null }) {
  // BEFORE the secret write, ask the port (refuseSpawnOnLiveHolder). A LIVE holder
  // ps-proven to be this checkout's proxy is ADOPTED, never raced -- rotating the secret under it is the
  // failure mode this guards: a spawn whose child never reached `listen` left a rotated secret the holder
  // did not know AND no record, so the next boot read `record_missing` -> `admin_rejected` -> retired a healthy
  // proxy. `retiredPid` is a holder this start() has already ended, so a stale answer naming it is not live.
  const seq = _adoptionSeq;
  const refused = await refuseSpawnOnLiveHolder({ port, dataDir: resolvedDataDir, proxyScript: PROXY_SCRIPT, headers: CONTROL_HEADERS, probeProcess: instanceRecord.isCheckoutProxy, retiredPid });
  if (seq !== _adoptionSeq) return { ok: false, running: false, error: 'superseded' };
  if (refused) {
    _lastProxyReason = 'spawn_refused_live_holder'; _mode = 'adopting'; _activeChildDataDir = resolvedDataDir;
    return _finishAdoption({ port, dataDir: resolvedDataDir, record: refused, seq });
  }
  _mode = 'child';
  _adopted = null;
  _adoptionPromise = null;
  // The mode is leaving 'adopted', and a spawned child reports its own death.
  _clearLivenessProbe();
  // This start really spawns (or is the failed-adoption fallback that spawned instead)
  // so a retry armed by an earlier death has nothing left to do.
  _clearDeferredRestart();
  // What the PREVIOUS proxy was still carrying when it stopped (readIncomingExitRecord).
  _lastExitRecord = null;
  _exitRecordLoad = readIncomingExitRecord({ dataDir: resolvedDataDir, setRecord: (record) => { _lastExitRecord = record; } });
  // A superseded child may exit late with _stopping still set; this spawn is not a stop, so the
  // stale flag can never opt a future crash out of the lead auto-restart.
  _stopping = false;
  // env: scrub ANTHROPIC_* vars so the proxy uses the keychain (the very
  // thing the user is opting into by enabling this proxy). The whole point
  // of Strategy 3 is to use claude.ai login — not whatever env vars happen
  // to be set by Memda or other tooling.
  const childEnv = childEnvFor({ port, resolvedDataDir }); // moved VERBATIM to spawn-custody.js: env + CTM_DATA_DIR
  // ALWAYS pinned, explicit or canonical: the child's authority directory must be the one the caller
  // that registered a native owner believes it is using.
  _activeChildDataDir = resolvedDataDir;
  // + (SEC-02): a fresh 32-byte hex admin secret AND the legacy caller secret per spawn
  // both written to the child's stdin (never env/argv — proxy-cli.js:_readSecretsFromStdin; line 1
  // is the admin secret, line 2 the caller secret). The admin half is kept in module memory below.
  _adminSecret = crypto.randomBytes(32).toString('hex');
  logRotatedSecret({ dataDir: resolvedDataDir, reason: _lastProxyReason }); // item 4: every rotation names itself and its branch (spawn-custody.js).
  // The pair is on disk BEFORE the child exists, so the next boot can adopt a survivor; written
  // HERE and only here, so an ADOPTED proxy keeps the pair it was spawned with and only a fresh spawn
  // rotates it.
  const instanceSecrets = instanceRecord.writeInstanceSecrets({ dataDir: resolvedDataDir, adminSecret: _adminSecret, clientSecret: crypto.randomBytes(32).toString('hex') });
  // The child's stdout/stderr ARE the log file (rotated once per generation inside
  // openProxyLogFd). No pipe to relay and nothing for an orphaned child to write into -- a write to a
  // dead parent's pipe is what killed the previous shape with EPIPE.
  const logFd = instanceRecord.openProxyLogFd(resolvedDataDir);
  try {
    _child = spawn(resolveRealNode(), [PROXY_SCRIPT], {
      detached: true,
      stdio: ['pipe', logFd, logFd],
      env: childEnv,
    });
  } catch (err) {
    instanceRecord.closeProxyLogFd(logFd);
    _lastError = err.message;
    _adminSecret = null;
    _mode = 'stopped';
    return { ok: false, running: false, error: err.message };
  }
  instanceRecord.closeProxyLogFd(logFd); // the child holds its own copy of the descriptor
  // CTM is never held open by the proxy it spawned -- the proxy outlives this process and the
  // next CTM adopts it, so nothing here may wait on its exit.
  _child.unref();
  // The moment THIS proxy became ours, read back at death time by _onProxyGone.
  _ownedSince = Date.now();
  _ownedPort = port;
  _handoffSuccessorPid = null;
  _listenedPid = null; // A NEW child has proven nothing yet; only its own /_health answer sets this.
  // THIS proxy is ours now, so the last foreign holder (if any) is stale diagnostics.
  _lastForeignHealthPid = null;
  _foreignHealthPidsSeen.clear();
  // Once per _spawnFresh -- the supervisor side of the pair. The child's own log
  // line cannot name the process that created it, and the two pids side by side are what needs.
  process.stderr.write(`[oauth-proxy-supervisor] spawned proxy pid=${_child.pid}\n`);
  // The survivor leaves ctm.service's cgroup or a restart reaps
  // it -- not awaited, failure REPORTED, never fatal (_startScopeMove, moved VERBATIM to spawn-custody.js).
  _startScopeMove(_child.pid);
  // Capture THIS spawn so a superseded child's late 'exit' (stop -> start, or a rapid
  // restart) cannot null the current child's handle / admin secret out from under a fresh boot.
  const child = _child;
  // Line 1 (admin) and line 2 (caller secret) on stdin, never env/argv (writeChildSecrets).
  const handoffError = writeChildSecrets({ child: _child, adminSecret: _adminSecret, clientSecret: instanceSecrets.clientSecret });
  if (handoffError) _lastError = handoffError;
  // Arm the lease-renewal probe for THIS child, exactly as the adopted path arms its own. Armed
  // after the secret write so the first tick already has a secret to authenticate with.
  _armLivenessProbe({ port, dataDir: resolvedDataDir });
  _startedAt = Date.now();
  child.on('error', (err) => {
    _lastError = err.message;
  });
  child.on('exit', (code, signal) => {
    // Logged BEFORE the superseded-child guard below ON PURPOSE -- a late exit by
    // a child that stop/start superseded is exactly the event needs to see, and the guard is
    // about module state ownership, not about whether the process died.
    process.stderr.write(`[oauth-proxy-supervisor] proxy child exited pid=${child.pid} code=${code} signal=${signal}\n`);
    // A superseded child (stop -> start, or a rapid restart) can exit LATE, after a newer
    // child is live -- or while a newer start is still `adopting`. Either way its exit owns none
    // of the module state below; running _onProxyGone would retire that start's pending adoption.
    if (child !== _child || _mode === 'adopting') return;
    logFailedSpawn({ child, code, listened: _listenedPid === child.pid, stopping: _stopping }); // Line + condition live in spawn-custody.js; `listened` is this child's own /_health proof, not a record read here.
    _onProxyGone({ code, signal, port, dataDir: resolvedDataDir });
  });
  // A fresh child has an empty token registry. Replay ours without blocking the caller
  // (start is synchronous) -- and ALWAYS, because this pass is also what ends the child's warming window.
  _replayLeadTokens({ port }).catch((err) => {
    process.stderr.write(`[oauth-proxy-supervisor] lead replay failed: ${String(err && err.message || err).slice(0, 200)}\n`);
  });
  return { ok: true, running: true, port, pid: _child.pid, mode: 'child' };
}

/**
 * Everything the child's 'exit' event owns. `dataDir` and
 * `port` are the ones THIS spawn was started with, so a recovery restart can never be retargeted by a
 * changed environment.
 */
function _onProxyGone({ code, signal, port, dataDir }) {
  _adoptionSeq += 1; // Retire background health work belonging to the proxy that just exited.
  // An ADOPTED proxy has no child handle, so this handler is reached from the probe (or from an
  // admin call that could not connect) rather than from an 'exit' event. Everything below is the same
  // recovery either way; only the reaping differs, because the record a dead adopted pid left behind is
  // stale truth that start would otherwise have to discover by ps.
  const adoptedPid = _mode === 'adopted' || _mode === 'adopting' ? (_adopted ? _adopted.pid : null) : null;
  // The pid the exit line names, captured before the state reset below.
  const gonePid = _child ? _child.pid : adoptedPid;
  // How long the proxy that just died had been OURS, read before the reset below clears
  // it. A death after a full reset window is not one more failure in the same storm.
  const ownedSinceAtDeath = _ownedSince;
  _clearLivenessProbe();
  // The next identity starts with a clean heartbeat verdict.
  _heartbeatFailing = false;
  if (adoptedPid !== null) {
    process.stderr.write(`[oauth-proxy-supervisor] adopted proxy pid=${adoptedPid} gone\n`);
    logUnlink('onProxyGone', adoptedPid);
    instanceRecord.unlinkInstanceRecord({ dataDir });
  }
  if (code !== 0 && !signal) {
    _lastError = `exited code=${code}`;
  }
  _child = null;
  _startedAt = null;
  _ownedSince = null;
  _ownedPort = null;
  _handoffSuccessorPid = null;
  _adminSecret = null;
  _activeChildDataDir = null;
  _adopted = null;
  _mode = 'stopped';
  // The dead child's in-memory token table is gone; any revoke that was still
  // pending against it no longer has anything to reap.
  _pendingLeadRevokes.clear();
  const wasStopping = _stopping;
  _stopping = false;
  // The child records every SIGTERM exit, including the one a deliberate stop sent. A stop
  // is not a restart, so its record must not become the next start's "previous exit".
  if (wasStopping) clearExitRecord({ dataDir });
  // With keeping the lease renewed, a linger under a live CTM is already a bug -- so a clean
  // code-0 exit nobody asked for is reported as what it is (and recovered below like any other exit).
  if (!wasStopping && code === 0 && !signal) {
    _lastError = 'exited code=0 unrequested';
    process.stderr.write(`[oauth-proxy-supervisor] proxy pid=${gonePid} exited code=0 without stop()\n`);
  }
  // + ANY exit stop did not ask for -- clean or not -- with live lead tokens must
  // bring the proxy back so those tokens keep working. A graceful stop opts out via _stopping.
  //
  // The restart is never DROPPED. A death that lands inside the back-off window is
  // DEFERRED onto one unref'd timer for the remaining delay (10 s, 20 s, 40 s, … capped at
  // PROXY_RESTART_MAX_DELAY_MS), and a proxy that had been up for PROXY_RESTART_RESET_AFTER_MS before
  // dying starts the ladder over. A second death while the timer is armed arms no second timer -- the
  // one already armed owns the next attempt.
  if (!wasStopping && _leadTokens.size > 0) {
    if (ownedSinceAtDeath !== null && Date.now() - ownedSinceAtDeath >= PROXY_RESTART_RESET_AFTER_MS) {
      _restartFailures = 0;
    }
    const delay = _restartDelayMs(_restartFailures);
    _restartFailures += 1;
    const due = _lastLeadAutoRestartAt + delay;
    if (Date.now() >= due) {
      _lastLeadAutoRestartAt = Date.now();
      // The restart is bound to the directory the DEAD child was actually running with
      // captured here rather than re-resolved from a possibly-changed environment. A restart therefore
      // cannot silently move the authority root out from under a surviving native owner.
      start({ port, dataDir });
    } else if (!_deferredRestartTimer) {
      const waitMs = due - Date.now();
      process.stderr.write(`[oauth-proxy-supervisor] model-proxy-restart-deferred delayMs=${waitMs} failures=${_restartFailures}\n`);
      // The armed retry's due time is what an admin call reports as "retry in Ns".
      _deferredRestartDueAt = due;
      _deferredRestartTimer = setTimeout(() => {
        _deferredRestartTimer = null;
        // Re-checked at fire time: a lead launch may have restarted the proxy first, this CTM may have
        // been stopped, or the last lead token may since have been revoked -- all three make it moot.
        if (isRunning() || _stopping || _leadTokens.size === 0) return;
        _lastLeadAutoRestartAt = Date.now();
        start({ port, dataDir });
      }, waitMs);
      // A pending retry is never a reason for CTM to stay alive.
      _deferredRestartTimer.unref();
    }
  }
}

function stop() {
  const mode = _mode;
  // Whatever happens below, this CTM is no longer watching that pid.
  _clearLivenessProbe();
  // An explicit stop cancels the deferred retry too -- a stopped CTM must not be
  // resurrected by its own timer. Cleared before the isRunning early-return below, because that is
  // exactly the state a deferred retry leaves behind (nothing running, a retry pending).
  _clearDeferredRestart();
  // A stopped CTM has no heartbeat verdict to carry into the next start.
  _heartbeatFailing = false;
  if (!isRunning()) {
    _adminSecret = null;
    _activeChildDataDir = null;
    _adopted = null;
    return { ok: true, running: false, alreadyStopped: true, mode };
  }
  const dataDir = _activeChildDataDir;
  // The record and the secret may be unlinked only for a pid THIS stop really
  // ended -- ps-proven and signalled, or already gone. Child mode owns its own pid outright (a failed
  // signal returns early); the ADOPTED rule lives in lib/oauth-proxy-supervisor/stop-custody.js.
  let stopResult = { endOwned: true, leftRecord: null };
  if (mode === 'child') {
    // Mark this exit as deliberate so the lead-token auto-restart in
    // the 'exit' handler stands down.
    _stopping = true;
    // Ask first (POSIX: today's child.kill('SIGTERM'), the whole stop there; win32: the IPC
    // request), then on win32 stop the tree through the seam, since the child may have no IPC channel.
    const asked = requestShutdown(_child); if (!supportsGracefulSignal()) killTree(_child.pid, { signal: 'SIGTERM' });
    else if (!asked) return { ok: false, error: 'stop request not delivered' };
  } else if (_adopted) {
    // An explicit stop -- the /api/setup/oauth-proxy/stop path -- is the one caller allowed to
    // end a proxy this CTM did not spawn, and only after ps proved the pid is still that proxy.
    stopResult = stopAdopted({ pid: _adopted.pid, probeProcess: instanceRecord.probeProxyProcess, isProcessAlive: instanceRecord.isProcessAlive });
  }
  // An adoption in flight is superseded here: its continuation must not adopt (or spawn) after a stop.
  _adoptionSeq += 1;
  _adoptionPromise = null;
  // The record and the secret are THIS CTM's files: an explicit stop leaves neither behind, so the next
  // boot cannot resurrect a proxy that was deliberately stopped -- qualifies that with `endOwned`.
  if (dataDir && stopResult.endOwned) {
    logUnlink('stop', mode === 'child' ? (_child && _child.pid) : (_adopted && _adopted.pid));
    instanceRecord.unlinkInstanceRecord({ dataDir });
    instanceRecord.unlinkInstanceSecrets({ dataDir });
  }
  if (stopResult.leftRecord) logStopLeftRecord(stopResult.leftRecord.pid, stopResult.leftRecord.error);
  _adminSecret = null;
  _activeChildDataDir = null;
  if (mode !== 'child') _ownedPort = null;
  _handoffSuccessorPid = null;
  // An adopted proxy is CTM's memory of a process it never owned, so the stop above ends that
  // memory here. A child's own 'exit' handler owns the same reset, and only after the process is really
  // gone -- the handle stays live until then so a start in between is still refused.
  if (mode !== 'child') {
    _adopted = null;
    _mode = 'stopped';
  }
  return { ok: true, running: false, mode };
}

async function status({ port = DEFAULT_PORT } = {}) {
  if (!isRunning()) {
    return {
      running: false,
      port,
      pid: null,
      mode: _mode,
      generation: null,
      closureHash: null,
      uptime_ms: null,
      health: null,
      last_error: _lastError,
      // A stopped supervisor still reports where the crash ladder stands and
      // whether a retry is armed -- that is the state a deferred restart lives in.
      restart_failures: _restartFailures,
      deferred_restart_armed: !!_deferredRestartTimer,
      last_foreign_health_pid: _lastForeignHealthPid,
    };
  }
  let health = null;
  try {
    health = await _controlHealth(port, { signal: AbortSignal.timeout(2000) });
  } catch (err) {
    // Unchanged meaning -- only a network/protocol failure lands here; an unsuccessful status is a
    // null health that leaves `_lastError` alone, and the helper releases its body either way.
    _lastError = `health probe failed: ${err.message}`;
  }
  // Never include the admin secret here — status() is a diagnostics surface
  // that can end up in logs/UI.
  return {
    running: true,
    port,
    // Which identity is answering -- a child this CTM spawned, or a surviving proxy it adopted.
    mode: _mode,
    pid: _ownedPid(),
    generation: _adopted ? _adopted.generation : 1,
    closureHash: _adopted ? _adopted.closureHash : null,
    uptime_ms: _startedAt ? Date.now() - _startedAt : null,
    // The two things the PROXY knows and CTM does not -- lifted from /_health when it answered.
    openStreams: health && Number.isSafeInteger(health.open_streams) ? health.open_streams : null,
    draining: health ? !!health.draining : null,
    health,
    last_error: _lastError,
    // The crash ladder's position, whether a retry is armed, and the last
    // foreign pid that answered /_health where ours should have (see _noteForeignHealth).
    restart_failures: _restartFailures,
    deferred_restart_armed: !!_deferredRestartTimer,
    last_foreign_health_pid: _lastForeignHealthPid,
  };
}

/**
 * What the NEXT boot will do with the model proxy. The preflight's `proxy` field is
 * this answer, passed through by lib/restart-preflight.js -- never recomputed there.
 *
 * This reads LIVE state only -- the published record and the proxy's own `/_health` -- never this
 * module's `_mode`: a preflight answers for the next boot, which adopts whatever the record names
 * whether or not this process is the one that spawned it. The verdict is the boot's own rule: no
 * record on this port means nothing to do (`none`); a record the port does not answer for is the stale
 * truth the boot reaps and replaces (`spawn`); a record whose pid IS the process answering is adopted
 * or handed off when the code on disk is not the code that process loaded. `closureDiffers:null` means
 * the answering proxy published no closure at all (an older build), which is adoptable as it stands.
 *
 * @returns {Promise<{action:'adopt'|'handoff'|'spawn'|'none', pid:number|null,
 *   openStreams:number|null, closureDiffers:boolean|null}>}
 */
async function proxyPreflight({ port = DEFAULT_PORT, dataDir } = {}) {
  const resolvedDataDir = typeof dataDir === 'string' && dataDir.trim() ? path.resolve(dataDir) : getDataDir();
  const record = instanceRecord.readInstanceRecord({ dataDir: resolvedDataDir });
  if (!record || record.port !== port) {
    return { action: 'none', pid: null, openStreams: null, closureDiffers: null };
  }
  const health = await _probeHealth(port);
  // Same test _finishAdoption makes: the record names the process that must be answering on the port.
  if (!health || health.pid !== record.pid) {
    return { action: 'spawn', pid: null, openStreams: null, closureDiffers: null };
  }
  // The same seam the adoption decision reads: the disk side of the closure comparison.
  const closureDiffers = Array.isArray(health.closure_files) && typeof health.closure_hash === 'string'
    ? _hashClosureFiles(health.closure_files) !== health.closure_hash
    : null;
  return {
    action: closureDiffers ? 'handoff' : 'adopt',
    pid: health.pid,
    openStreams: Number.isSafeInteger(health.open_streams) ? health.open_streams : null,
    closureDiffers,
  };
}

/**
 * at boot: is there a proxy on this port that this data dir already owns -- a published
 * record whose pid is a live proxy process? server.js's boot-start gate asks this beside MEMDA_AUTH_METHOD
 * because the live proof found the primary does NOT set that method (its proxy is started later by the
 * setup surface): without this question a proxy that survived the restart was never adopted, its lead
 * tokens never re-tracked, and the restore_complete row said `spawn`. Sync on purpose -- the gate is in
 * the sync boot path -- and it reuses the exact test start() makes before adopting (`isProxyProcess`).
 * A stale record (pid gone) is NOT a survivor: start() is not called for it, so an operator who never
 * configured the proxy never gets one spawned by a leftover file.
 */
function hasLiveSurvivor({ port = DEFAULT_PORT, dataDir } = {}) {
  const resolvedDataDir = typeof dataDir === 'string' && dataDir.trim() ? path.resolve(dataDir) : getDataDir();
  const record = instanceRecord.readInstanceRecord({ dataDir: resolvedDataDir });
  return !!record && record.port === port && instanceRecord.isProxyProcess(record.pid);
}

// test seam: the renewal request itself. Injectable so a case can count heartbeats without touching
// the proxy. Production never calls the setter; _resetForTest restores it.
let _probeAdminSecretImpl = _probeAdminSecret;

function _setProbeAdminSecretForTest(fn) {
  _probeAdminSecretImpl = typeof fn === 'function' ? fn : _probeAdminSecret;
}

// ── readiness ────────────────────────────────────────────────────────
// Poll cold-start health within the caller's unchanged deadline. A replay also supplies its
// generation predicate so a stop, reset or child exit retires it before another probe or success.
const HEALTH_POLL_INTERVAL_MS = 100;

async function waitForHealth({ port = DEFAULT_PORT, timeoutMs = 2000, signal } = {}) {
  // An adoption in flight decides whether /_health will be answered by the proxy already
  // listening or by the child start falls back to. Every caller already follows start with this
  // wait, so this is the one place that must outlast the decision.
  if (_adoptionPromise) {
    await _adoptionPromise.catch(() => {
      // expected: a failed adoption already reaped the record and spawned a child; the loop below is
      // the verdict on whichever proxy is now listening.
    });
  }
  return _pollHealth({ port, timeoutMs, signal });
}

// The bare /_health poll, with no adoption wait in front of it. `_replayLeadTokens` runs INSIDE
// `_finishAdoption` (the adoption promise itself), so it must use this one: awaiting the adoption from
// there is a wait on oneself, and the replay -- hence the adoption -- would never finish.
async function _pollHealth({ port = DEFAULT_PORT, timeoutMs = 2000, signal, isCurrent = () => true } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!isCurrent()) return false;
    if (signal?.aborted) throw signal.reason || new Error('proxy health wait aborted');
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    const probeTimeout = Math.max(1, Math.min(500, remaining));
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/_health`, {
        headers: CONTROL_HEADERS,
        signal: signal ? AbortSignal.any([AbortSignal.timeout(probeTimeout), signal]) : AbortSignal.timeout(probeTimeout),
      });
      if (!resp.ok) {
        await _releaseControlResponse(resp);
        if (!isCurrent()) return false;
      } else {
        if (!isCurrent()) {
          await _releaseControlResponse(resp);
          return false;
        }
        // A 200 is only OURS when the pid inside it is the pid this module owns. A
        // foreign listener on the port answers /_health perfectly well, and accepting that answer is
        // what turns "the proxy died" into "the route push failed with no admin secret".
        const expected = port === _ownedPort ? _ownedPid() : null;
        // No owned pid (mode 'stopped', or a bare-port probe from a caller with no identity) keeps the
        // legacy meaning: anything that answers 200 is up.
        if (expected === null) {
          await _releaseControlResponse(resp);
          return true;
        }
        // The body is consumed exactly ONCE, here -- a second read is what `_releaseControlResponse`
        // would otherwise be left to do, and a consumed body is already released.
        let body = null;
        try {
          body = await resp.json();
        } catch (err) {
          // expected: a non-JSON or truncated /_health body (a proxy mid-start, or a foreign listener
          // that answers 200 with something else) -- the identity check below is the verdict, and an
          // unparsable body is simply not our pid.
          void err;
        }
        if (!isCurrent()) return false;
        if (body && (body.pid === expected || (body.pid === _handoffSuccessorPid && _handoffSuccessorPid !== null))) { _listenedPid = body.pid; return true; } // This pid answered AT ITS OWN identity -- the durable proof it reached `listen`.
        _noteForeignHealth(body && body.pid, expected, port);
      }
    } catch {
      // expected: connection refused during cold start, or the probe's own
      // AbortSignal timing out -- keep polling until the deadline.
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, Math.min(HEALTH_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now()))));
  }
}

async function _adminRequest({ port = DEFAULT_PORT, method, path: adminPath, body, timeoutMs = 2000, returnHttpErrors = false, signal }) {
  if (!isRunning() || !_adminSecret) {
    // "not running (no admin secret)" is what told a lead and the user that the proxy was
    // DOWN while a live proxy of this checkout served the box. A port answered by a pid this
    // CTM cannot authenticate to is a different fact, and the armed rev-1 retry says when it will be retried.
    if (_lastForeignHealthPid !== null && !isRunning()) {
      const secs = _deferredRestartDueAt === null ? 'unknown' : Math.ceil(Math.max(0, _deferredRestartDueAt - Date.now()) / 1000);
      throw new ProxyAdminError('proxy_port_held', `port ${port} held by pid ${_lastForeignHealthPid} that this CTM cannot authenticate to; retry in ${secs}s`);
    }
    throw new ProxyAdminError('proxy_not_running', 'oauth-proxy is not running (no admin secret)');
  }
  let resp;
  try {
    resp = await fetch(`http://127.0.0.1:${port}${adminPath}`, {
      method,
      headers: {
        ...CONTROL_HEADERS,
        'Content-Type': 'application/json',
        [ADMIN_HEADER]: _adminSecret,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // A refused/reset connection to an ADOPTED proxy is a liveness answer for free.
    _probeAdoptedAfterAdminFailure({ port, err });
    throw new ProxyAdminError('proxy_unreachable', `admin request failed: ${err.message}`);
  }
  if (!resp.ok) {
    if (returnHttpErrors) {
      let errorBody = null;
      try { errorBody = await resp.json(); } catch { /* expected: an empty or non-JSON rejection */ }
      await _releaseControlResponse(resp);
      return errorBody && typeof errorBody === 'object'
        ? { ...errorBody, http_status: resp.status }
        : { error: 'admin_request_failed', http_status: resp.status };
    }
    let reason = `admin request ${adminPath} -> ${resp.status}`;
    try {
      const errBody = await resp.json();
      if (errBody && errBody.error) reason = errBody.detail ? `${errBody.error} (${errBody.detail})` : String(errBody.error); // Name the OS errno
    } catch {
      // expected: a non-JSON error body (e.g. plain 401 text) — the status-based
      // reason above is enough.
    }
    await _releaseControlResponse(resp);
    throw new ProxyAdminError('admin_request_failed', reason);
  }
  const len = resp.headers.get('content-length');
  if (resp.status === 204 || len === '0') {
    await _releaseControlResponse(resp);
    return null;
  }
  try {
    return await resp.json();
  } catch {
    await _releaseControlResponse(resp);
    return null;
  }
}

/**
 * Ask the running proxy to hand its listening sockets and its memory-only state to a
 * successor it spawns from disk. Resolves once the proxy answered 202 -- which it does only after the
 * successor is genuinely serving AND the predecessor stopped accepting -- or throws a ProxyAdminError
 * carrying the 409 reason (`already_draining`, `successor_not_ready`, `spawn_failed`).
 *
 * The two deadlines are TEST OVERRIDES and travel in the admin body only, never in the environment; the
 * client's own wait outlives the proxy's readiness deadline, so a handoff the PROXY decides to abandon is
 * reported by its own 409 rather than by a socket timeout here.
 *
 * @returns {Promise<{ok:true, generation:number, successorPid:number, handoffMs:number}>}
 */
async function requestHandoff({ port = DEFAULT_PORT, reason = 'closure-changed', readyDeadlineMs, drainDeadlineMs, signal } = {}) {
  const body = { reason };
  if (Number.isSafeInteger(readyDeadlineMs) && readyDeadlineMs > 0) body.readyDeadlineMs = readyDeadlineMs;
  if (Number.isSafeInteger(drainDeadlineMs) && drainDeadlineMs > 0) body.drainDeadlineMs = drainDeadlineMs;
  const readyMs = Number.isSafeInteger(readyDeadlineMs) && readyDeadlineMs > 0 ? readyDeadlineMs : HANDOFF_READY_DEADLINE_MS;
  const result = await _adminRequest({
    port,
    method: 'POST',
    path: '/_admin/handoff',
    body,
    timeoutMs: readyMs + 5000,
    returnHttpErrors: true,
    signal,
  });
  if (result && result.ok === true && Number.isSafeInteger(result.successorPid)) {
    _handoffSuccessorPid = result.successorPid;
    return { ok: true, generation: result.generation, successorPid: result.successorPid, handoffMs: result.handoffMs };
  }
  const refused = String((result && (result.reason || result.error)) || 'handoff_refused');
  const err = new ProxyAdminError('handoff_refused', refused);
  err.reason = refused;
  throw err;
}

// Test seam: the disk-side closure hash the compatibility decision compares, injectable so a
// test can make an otherwise-compatible adoption read `upgrade-pending` without editing source.
// Production never calls the setter.
let _hashClosureFiles = hashClosureFiles;

function _setHashClosureFilesForTest(fn) {
  _hashClosureFiles = typeof fn === 'function' ? fn : hashClosureFiles;
}

// Test seam: pushRoutesNow reaches the live Memda feed on
// 3457, which a unit test must never touch. Tests inject a stub here; production
// code never calls it. Pass null to restore the real fetch.
let _routeFetcher = _fetchProviderRoutes;

function _setRouteFetcherForTest(fn) {
  _routeFetcher = typeof fn === 'function' ? fn : _fetchProviderRoutes;
}

// Full replace of the proxy's route table (POST /_admin/routes). Called
// after a healthy spawn, and again whenever a provider is created/updated/
// deleted (server.js's provider-save paths call this — wiring is added in
// the same commit that touches those routes, per the sequencing rule).
async function pushRoutesNow({ port = DEFAULT_PORT, signal } = {}) {
  const routes = await _routeFetcher();
  await _adminRequest({ port, method: 'POST', path: '/_admin/routes', body: { routes }, signal });
  return { ok: true, count: routes.length };
}

// Push the full pick table and its cleared marks; stores shallow copies for start's replay.
async function pushLeadWorkerPicks(picks, { port = DEFAULT_PORT, cleared = [] } = {}) {
  _leadWorkerPicks = Array.isArray(picks) ? picks.map((pick) => ({ ...pick })) : [];
  _leadWorkerCleared = Array.isArray(cleared) ? cleared.slice() : [];
  try {
    await _adminRequest({ port, method: 'POST', path: '/_admin/lead-worker-picks', body: { picks: _leadWorkerPicks, cleared: _leadWorkerCleared } });
  } catch (err) {
    return { ok: false, reason: String(err && err.message || err).slice(0, 200) };
  }
  return { ok: true };
}

async function mintWorkerToken({ ctmSessionId, aliases, ttlMs, generation, modelId, routeId, harness, policyRevision, capabilityRevision, capabilityBasis, policy, carry, delegationInvocationId, port = DEFAULT_PORT } = {}) {
  const result = await _adminRequest({
    port,
    method: 'POST',
    path: '/_admin/tokens',
    body: workerTokenAdminBody({ ctmSessionId, aliases, ttlMs, generation, modelId, routeId, harness, policyRevision, capabilityRevision, capabilityBasis, policy, carry, delegationInvocationId, dataDir: _activeChildDataDir }),
  });
  if (!result || typeof result.token !== 'string') {
    throw new ProxyAdminError('mint_failed', 'proxy did not return a token');
  }
  return result.token;
}

async function extendWorkerToken(token, { ttlMs, port = DEFAULT_PORT } = {}) {
  await _adminRequest({ port, method: 'POST', path: '/_admin/tokens/extend', body: { token, ttlMs } });
  return true;
}

async function revokeWorkerToken(token, { port = DEFAULT_PORT } = {}) {
  await _adminRequest({ port, method: 'DELETE', path: '/_admin/tokens', body: { token } });
  return true;
}

// ── lead tokens ──────────────────────────────────────────────
// A long-lived interactive LEAD session needs a token CTM generates itself, with
// no worker binding/budget/expiry, that stays valid until revoked and survives a
// proxy restart (CTM replays its registry). Worker tokens are untouched.

// Best-effort reaper for lead revokes whose admin DELETE did not land while the
// proxy was up. Fail-closed: a token stays in _pendingLeadRevokes (and is never
// re-registered by a replay) until its delete succeeds. Callers await it but
// ignore the result -- it owns its own diagnostics.
async function _flushPendingLeadRevokes({ port = DEFAULT_PORT } = {}) {
  if (_pendingLeadRevokes.size === 0 || !isRunning()) return;
  for (const token of [..._pendingLeadRevokes]) {
    try {
      await _adminRequest({ port, method: 'DELETE', path: '/_admin/tokens', body: { token } });
      _pendingLeadRevokes.delete(token);
    } catch (err) {
      process.stderr.write(`[oauth-proxy-supervisor] lead revoke still pending token=…${_leadTokenSuffix(token)}\n`);
    }
  }
}

async function registerLeadToken(registration = {}) {
  const { port = DEFAULT_PORT, ...input } = registration;
  await _flushPendingLeadRevokes({ port });
  if (!isRunning()) return { ok: false, reason: 'proxy_unavailable' };
  const entry = _normalizeLeadRegistration(input);
  if (!entry) {
    const missingExact = (input.purpose === undefined || input.purpose === 'routed-primary')
      && (!Array.isArray(input.bindings) || input.bindings.length < 1
        || !Number.isSafeInteger(input.processGeneration) || input.processGeneration < 1);
    return { ok: false, reason: missingExact ? 'exact_binding_required' : 'invalid_lead_registration' };
  }
  const token = 'ctml_' + crypto.randomBytes(16).toString('hex');
  try {
    await _adminRequest({ port, method: 'POST', path: '/_admin/tokens', body: { kind: 'lead', token, ...entry } });
  } catch (err) {
    // Review item 3: a failed admin call is AMBIGUOUS, not necessarily a refused registration. The child
    // may have committed this grant and then lost the acknowledgment to a timeout, a reset, or the
    // caller's own 2s budget -- in which case CTM would otherwise forget a token that is live on the
    // child. `token` was generated for THIS attempt and exists nowhere else, so keeping a revoke
    // obligation for it is the only correct cleanup: the existing reaper DELETEs it on the next
    // register/revoke/replay, and a dead child clears the set because its table died with it. No new
    // timer and no retry loop is introduced -- the obligation rides the existing mechanism.
    //
    // Deliberately NOT done for adoptLeadToken(): an adopted token is the parent's own, long-lived
    // identity, so a failed adoption must never schedule its deletion.
    _pendingLeadRevokes.add(token);
    return { ok: false, reason: 'admin_rejected', error: String(err && err.message || err).slice(0, 200) };
  }
  _leadTokens.set(token, entry);
  return { ok: true, token };
}

async function revokeLeadToken(token, { port = DEFAULT_PORT } = {}) {
  logLeadRevoke(token, _leadTokens.get(token)); // Logged BEFORE the first await so the synchronous caller is still on the stack -- observation only.
  await _flushPendingLeadRevokes({ port });
  _leadTokens.delete(token);
  if (!isRunning()) {
    // The child is gone; its in-memory token table died with it. A restarted
    // child only gets registry entries replayed, and this token is no longer in the registry, so the
    // revoke has landed -- but the next generation was never TOLD, and a late request from a dying CLI
    // would read 'missing'. Remember it and relay it as a revocation on the next replay.
    rememberUndeliveredRevocation(_undeliveredLeadRevokes, token);
    return { ok: true, proxyReached: false };
  }
  try {
    await _adminRequest({ port, method: 'DELETE', path: '/_admin/tokens', body: { token } });
  } catch (err) {
    // Fail closed: the proxy is up and still authorizes this token, so it must
    // be reaped later rather than reported as revoked.
    _pendingLeadRevokes.add(token);
    return { ok: false, reason: 'revoke_pending', error: String(err && err.message || err).slice(0, 200) };
  }
  _pendingLeadRevokes.delete(token);
  return { ok: true, proxyReached: true };
}

function leadTokenCount() {
  return _leadTokens.size;
}

// A CTM restart that adopts a surviving PTY host loses the CTM-memory lead registry, so the
// adopted lead's next prompt would never get a reply. Re-register its persisted token here: the
// entry joins _leadTokens, so a later child spawn replays it, and a live child is told directly.
const LEAD_TOKEN_PATTERN = /^ctml_[0-9a-f]{32}$/;
// Bounded readiness budget for adopting into a child that is still coming up. Same
// budget start()'s replay waits out; this is a wait on real health, never a sleep.
const LEAD_TOKEN_ADOPT_READY_TIMEOUT_MS = 5000;

// Register one lead token against the live child and require its acknowledgment.
// adoptLeadToken() runs the instant a surviving PTY host is adopted -- often while the
// proxy child it just spawned is still starting -- so a bare POST reads the expected
// cold-start connect refusal as a rejection (a rejection can be logged a moment
// before "proxy listener bound"). Wait out real health first, then report
// ok only once the child has acknowledged the registration.
async function _registerLeadTokenIntoChild({ token, port }) {
  const healthy = await waitForHealth({ port, timeoutMs: LEAD_TOKEN_ADOPT_READY_TIMEOUT_MS });
  if (!healthy || !isRunning()) {
    return { ok: false, reason: 'proxy_unavailable', error: 'proxy child did not become ready' };
  }
  // The wait above can outlive the adoption: a revoke (or a superseding adoption) may
  // have landed meanwhile, and registering now would resurrect a token CTM has already
  // given up on. Re-read the trusted CTM-side state -- and take the binding from that
  // re-read, so the newest adoption always wins -- instead of using the values the
  // caller passed before the wait.
  const entry = _leadTokens.get(token);
  if (!entry || _pendingLeadRevokes.has(token)) return { ok: false, reason: 'revoked' };
  try {
    await _adminRequest({ port, method: 'POST', path: '/_admin/tokens', body: { kind: 'lead', token, ...entry } });
  } catch (err) {
    const reason = err && err.code === 'proxy_not_running' ? 'proxy_unavailable' : 'admin_rejected';
    return { ok: false, reason, error: String(err && err.message || err).slice(0, 200) };
  }
  // The acknowledgment itself can come too late: if the entry went away while the child
  // was registering it, this registration is unwanted. Reap it through the existing
  // revoke path (which re-arms the fail-closed pending-delete reaper if the child cannot
  // be reached) and never report ok.
  if (!_leadTokens.has(token)) {
    await revokeLeadToken(token, { port });
    return { ok: false, reason: 'revoked' };
  }
  return { ok: true };
}

async function adoptLeadToken(registration = {}) {
  const { token, port = DEFAULT_PORT, ...input } = registration;
  if (typeof token !== 'string' || !LEAD_TOKEN_PATTERN.test(token)) return { ok: false, reason: 'invalid_token' };
  const entry = _normalizeLeadRegistration(input);
  if (!entry) {
    const missingExact = (input.purpose === undefined || input.purpose === 'routed-primary')
      && (!Array.isArray(input.bindings) || input.bindings.length < 1
        || !Number.isSafeInteger(input.processGeneration) || input.processGeneration < 1);
    return { ok: false, reason: missingExact ? 'missing_exact_binding' : 'invalid_binding' };
  }
  if (_pendingLeadRevokes.has(token)) return { ok: false, reason: 'revoked' };
  const existing = _leadTokens.get(token);
  if (existing && _leadEntryKey(existing) !== _leadEntryKey(entry)) return { ok: false, reason: 'conflicting_binding' };
  // The registry entry is set BEFORE the child exists and is NEVER removed on a failed
  // registration: it is what start()'s replay re-registers, so a transient readiness
  // failure must not cost the adopted PTY its token permanently. Deleting it here is
  // what left a surviving PTY 401 "token missing" long after the proxy came up (and what
  // could erase a concurrent adoption of the same token). An authoritative revoke is the
  // one thing that does remove it -- see the guards in _registerLeadTokenIntoChild().
  _leadTokens.set(token, existing || entry);
  if (!isRunning()) {
    // start() also replays every registry entry, including this one; the direct
    // registration below is what makes the acknowledgment observable to the caller.
    const started = start({ port });
    if (started && started.ok === false) {
      return { ok: false, reason: 'proxy_unavailable', error: String(started.error || '').slice(0, 200) };
    }
  }
  return _registerLeadTokenIntoChild({ token, port });
}

// Replay CTM's registry into this proxy generation. A handoff successor already holds tokens but
// needs routes and picks; retiring the generation stops health work and later replay mutations.
async function _replayLeadTokens({ port = DEFAULT_PORT, successor = false } = {}) {
  const generation = _adoptionSeq;
  const isCurrent = () => generation === _adoptionSeq && isRunning();
  // Never await our own adoption. Retired generations cannot continue replaying into a successor. an
  // EMPTY registry still runs this pass to its END -- the signal at the tail is what ends the child's
  // warming window, and a fresh child is born warming, so skipping it would leave 503s up for 15 s.
  if (!await _pollHealth({ port, timeoutMs: 5000, isCurrent }) || !isCurrent()) return;
  if (_leadTokens.size === 0 && !successor) return relayUndeliveredRevocations(_undeliveredLeadRevokes, { port, adminRequest: _adminRequest, replayComplete: true }); // nothing to replay is still a FINISHED replay.
  // Retry until it succeeds, but NEVER await -- the token replay below runs immediately.
  pushRoutesWithRetry({ push: () => pushRoutesNow({ port }), isCurrent, log: (line) => process.stderr.write(line) });
  for (const [token, entry] of _leadTokens) {
    if (!isCurrent()) return;
    // Never resurrect a token whose revoke is still pending.
    if (_pendingLeadRevokes.has(token)) continue;
    try {
      await _adminRequest({ port, method: 'POST', path: '/_admin/tokens', body: { kind: 'lead', token, ...entry } });
    } catch (err) {
      process.stderr.write(`[oauth-proxy-supervisor] lead replay failed token=…${_leadTokenSuffix(token)}: ${String(err && err.message || err).slice(0, 200)}\n`);
    }
  }
  if (!isCurrent()) return;
  // A fresh child starts empty; replay CTM's picks and cleared marks together.
  if (_leadWorkerPicks.length || _leadWorkerCleared.length) {
    try {
      await _adminRequest({ port, method: 'POST', path: '/_admin/lead-worker-picks', body: { picks: _leadWorkerPicks, cleared: _leadWorkerCleared } });
    } catch (err) {
      process.stderr.write(`[oauth-proxy-supervisor] lead-worker-picks replay failed: ${String(err && err.message || err).slice(0, 200)}\n`);
    }
  }
  if (isCurrent()) { await _flushPendingLeadRevokes({ port }); await relayUndeliveredRevocations(_undeliveredLeadRevokes, { port, adminRequest: _adminRequest, replayComplete: true }); } // The replay landed -- deliver the revokes no child could be told about, then the ONE replay-complete signal (merged onto one line: this file sits at its frozen line ceiling).
}

async function getWorkerBudget(ctmSessionId, generation, { port = DEFAULT_PORT } = {}) {
  if (typeof ctmSessionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(ctmSessionId)) return null;
  const suffix = Number.isSafeInteger(Number(generation)) && Number(generation) > 0
    ? `?generation=${Number(generation)}` : '';
  return _adminRequest({ port, method: 'GET', path: `/_admin/workers/${ctmSessionId}/budget${suffix}`, returnHttpErrors: true });
}

// Ask the proxy (the budget authority) to grant the next lease; 200 accepted, 409 refused with a code, 404 no live budget.
async function renewWorkerLease(ctmSessionId, { generation, lease } = {}, { port = DEFAULT_PORT } = {}) {
  if (typeof ctmSessionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(ctmSessionId)) return { http_status: 400, accepted: false, code: 'invalid_session_id' };
  const result = await _adminRequest({ port, method: 'POST', path: `/_admin/workers/${ctmSessionId}/budget/lease`, body: { generation, lease }, returnHttpErrors: true });
  const out = result && typeof result === 'object' ? result : {};
  const code = out.code || out.error;
  return { http_status: out.http_status || 200, accepted: out.accepted === true,
    ...(out.accepted === true ? { lease: out.lease, limits: out.limits } : { code: code || 'admin_request_failed' }) };
}

// Lead stop: ask the proxy to journal a worker_lead_stop; 200 accepted, 409 a stop already exists, 404 no live budget.
async function stopWorkerBudget(ctmSessionId, { generation, kind = 'worker_lead_stop', mode, reason, requestedBy } = {}, { port = DEFAULT_PORT } = {}) {
  if (typeof ctmSessionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(ctmSessionId)) return { http_status: 400, accepted: false, code: 'invalid_session_id' };
  const result = await _adminRequest({ port, method: 'POST', path: `/_admin/workers/${ctmSessionId}/budget/stop`, body: { generation, kind, mode, reason, requestedBy }, returnHttpErrors: true });
  const out = result && typeof result === 'object' ? result : {};
  const code = out.code || out.error;
  return { http_status: out.http_status || 200, accepted: out.accepted === true,
    ...(out.stop ? { stop: out.stop } : {}), ...(out.accepted === true ? {} : { code: code || 'admin_request_failed' }) };
}

// Fix delegate-worker.js's readiness check only ever sees the REDACTED provider
// feed (no key, no caPem), so it cannot itself TLS-verify a private-CA upstream (e.g. an internal
// route behind a private Caddy CA). The proxy is the one process holding route.caPem
// per route, so the reachability probe runs there, over the admin channel -- this is just
// the client side of GET /_admin/routes/<alias>/probe.
async function probeRoute(alias, { timeoutMs = 2000, port = DEFAULT_PORT, signal } = {}) {
  const cappedTimeout = Math.max(1, Math.min(timeoutMs, 10000));
  return _adminRequest({
    port,
    method: 'GET',
    path: `/_admin/routes/${encodeURIComponent(alias)}/probe?timeoutMs=${cappedTimeout}`,
    timeoutMs: cappedTimeout + 1000, // outer admin fetch must outlive the proxy's own probe
    signal,
  });
}

// Generation readiness is stronger than probeRoute() reachability: it sends one fixed,
// minimal inference through the provider's configured wire and returns the proxy's
// normalized receipt. Admission release remains a caller responsibility.
async function probeRouteGeneration(alias, { model, timeoutMs = 30_000, port = DEFAULT_PORT, face } = {}) {
  const requestedTimeout = Number(timeoutMs);
  const cappedTimeout = Math.max(1, Math.min(Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : 30_000, 30_000));
  return _adminRequest({
    port,
    method: 'POST',
    path: `/_admin/routes/${encodeURIComponent(alias)}/generation-probe`,
    body: { model, timeoutMs: cappedTimeout, ...(typeof face === 'string' ? { face } : {}) },
    timeoutMs: cappedTimeout + 1000,
    returnHttpErrors: true,
  });
}

/** Test seam: drop every module global this module owns, so the next case starts from a cold boot. */
function _resetForTest() {
  _child = null;
  _startedAt = null;
  _lastError = null;
  _mode = 'stopped';
  _adopted = null;
  _adoptionPromise = null;
  _adoptionSeq += 1;
  _adminSecret = null;
  _activeChildDataDir = null;
  _lastExitRecord = null;
  _lastProxyReason = null;
  _exitRecordLoad = Promise.resolve();
  _stopping = false;
  _lastLeadAutoRestartAt = 0;
  // The retry timer is dropped, the crash ladder is back at zero, and the
  // foreign-pid diagnostic starts clean -- a case must never inherit another case's armed timer.
  _clearDeferredRestart();
  _restartFailures = 0;
  _ownedSince = null;
  _ownedPort = null;
  _handoffSuccessorPid = null;
  _listenedPid = null;
  _lastForeignHealthPid = null;
  _foreignHealthPidsSeen.clear();
  _portHolderNotAdoptable.clear();
  _leadTokens.clear();
  _pendingLeadRevokes.clear(); _undeliveredLeadRevokes.clear();
  _leadWorkerPicks = [];
  _leadWorkerCleared = [];
  _hashClosureFiles = hashClosureFiles;
  _probeAdminSecretImpl = _probeAdminSecret;
  _clearLivenessProbe();
  _livenessProbeMs = PROXY_LIVENESS_MS;
  _heartbeatFailing = false;
}

module.exports = {
  DEFAULT_PORT,
  start,
  stop,
  status,
  isRunning,
  // The proxy's own restart outcome for the restore_complete ledger row.
  lastRestartOutcome,
  waitForHealth,
  // The upgrade handoff CTM schedules on an `upgrade-pending` adoption.
  requestHandoff,
  pushRoutesNow,
  pushLeadWorkerPicks,
  listWorkerRoutes,
  probeRoute,
  probeRouteGeneration,
  mintWorkerToken,
  extendWorkerToken,
  revokeWorkerToken,
  getWorkerBudget,
  renewWorkerLease,
  stopWorkerBudget,
  registerLeadToken,
  revokeLeadToken,
  adoptLeadToken,
  leadTokenCount,
  LEAD_RESTART_MIN_INTERVAL_MS,
  // The back-off ladder's cap and reset window, plus the pure delay function they define.
  PROXY_RESTART_MAX_DELAY_MS,
  PROXY_RESTART_RESET_AFTER_MS,
  _restartDelayMs,
  // The adopted-mode probe cadence, exported beside the rate limit it mirrors.
  PROXY_LIVENESS_MS,
  // What the next boot will do with the proxy, for computeRestartPreflight({ proxy }).
  proxyPreflight,
  // at boot: the boot-start gate's second question -- a live recorded survivor is adopted
  // whether or not MEMDA_AUTH_METHOD names the proxy.
  hasLiveSurvivor,
  ProxyAdminError,
  _internals: {
    _pollHealth, // Deterministic health-lifetime tests use the real poller without spawning a child.
    _rowToAdminRoute,
    workerTokenAdminBody,
    ADMIN_HEADER,
    _setRouteFetcherForTest, _setSpawnForTest(fn) { spawn = typeof fn === 'function' ? fn : require('node:child_process').spawn; },
    // Shrink the adopted-mode probe cadence so a liveness case does not take 10 s (and so
    // the own bound can be checked against production's constant, which is exported beside it).
    _setLivenessProbeMsForTest,
    // The armed timer (read-only) and the renewal request the probe sends, so a case can
    // assert one timer is ever armed and count heartbeats without touching the proxy. Production never
    // calls the setter; the real implementation is exported beside it so a wrapper can call through.
    get _livenessTimer() { return _livenessTimer; },
    get _heartbeatFailing() { return _heartbeatFailing; },
    // The crash ladder's own state, read-only, so a fake-clock case can
    // assert the delay the module ACTUALLY chose (failures, armed retry) instead of inferring it from
    // spawn timing. Same convention as `_livenessTimer` above: production never reads these.
    get _restartFailures() { return _restartFailures; },
    get _deferredRestartTimer() { return _deferredRestartTimer; },
    get _ownedSince() { return _ownedSince; },
    get _lastForeignHealthPid() { return _lastForeignHealthPid; },
    get _child() { return _child; },
    // The exit/recovery entry point itself. Exported for the same reason `_pollHealth` is: a
    // death-storm case must drive the recovery decision deterministically (fake clock) rather than by
    // killing real children and racing real timers.
    _onProxyGone,
    // Pin the identity `_ownedPid` reads, so the pid-checked health predicate can be exercised
    // against a local stub server with no child at all. Pass null to release; _resetForTest releases it.
    _setOwnedIdentityForTest(identity) {
      if (!identity) { _mode = 'stopped'; _child = null; _adopted = null; _ownedPort = null; return; }
      _ownedPort = identity.port === undefined ? DEFAULT_PORT : identity.port;
      const pid = identity.pid;
      if (identity.mode === 'adopted') {
        _mode = 'adopted';
        _child = null;
        _adopted = { pid, generation: 1, closureHash: null, decision: 'test' };
        return;
      }
      _mode = 'child';
      _adopted = null;
      // The three members isRunning() and _ownedPid() read, and nothing else: no process is spawned.
      _child = { pid, killed: false, exitCode: null };
    },
    _probeAdminSecret,
    _setProbeAdminSecretForTest,
    // Make the disk-side closure hash disagree, so the adoption decision reads
    // `upgrade-pending` and the handoff path runs, without editing source. Pass null to restore.
    _setHashClosureFilesForTest,
    _leadTokens,
    _pendingLeadRevokes, _undeliveredLeadRevokes,
    // The directory the LIVE child was actually started with, resolved once at spawn.
    // Exposed read-only for tests that assert pinning; nothing here is a secret.
    get _activeChildDataDir() { return _activeChildDataDir; },
    // The async read+clear of the previous exit record that start kicked off; a test awaits it
    // before asserting lastRestartOutcome's previous-exit fields.
    get _exitRecordLoad() { return _exitRecordLoad; },
    // Test read/reset seam: a getter so tests see the CURRENT table after a
    // replay reassigns it, and a setter so a test can clear it in after().
    get _leadWorkerPicks() { return _leadWorkerPicks; },
    set _leadWorkerPicks(value) { _leadWorkerPicks = Array.isArray(value) ? value : []; },
    // Which identity this module holds ('stopped' | 'child' | 'adopting' | 'adopted') and the
    // adopted proxy's facts, plus the in-flight adoption decision a test can await.
    // The branch the last decision took, read-only, so a case can pin
    // `spawn_refused_live_holder` without inferring it from the spawn/refusal that DID (not) happen.
    get _lastProxyReason() { return _lastProxyReason; },
    get _mode() { return _mode; },
    get _adopted() { return _adopted; },
    get _adoptionPromise() { return _adoptionPromise; },
    // Test seam: forgets every module-global this module owns, so the next case in the same process
    // starts from a genuinely cold boot. It does NOT signal anything -- a case that started a proxy
    // stops it in its own t.after().
    _resetForTest,
  },
};
