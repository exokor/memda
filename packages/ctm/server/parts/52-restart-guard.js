const S = require('../state');
const validatedBoot = require('../../lib/validated-boot');
const { createRestartGate } = require('../../lib/restart-gate');
// the restart-inhibitor registry itself -- its SYNCHRONOUS twins (listSync/coveringSync) are the ONE
// classifier, shared verbatim with the Memda door -- plus the refusal-body shape helpers that live
// beside the session guard in lib/restart-guard.js.
const restartInhibitors = require('../../lib/restart-inhibitors');
const { getDataDir } = require('../../lib/data-dir');
// the pending restart-when-idle
// intent, read for the gate's additive `intent` field. One small JSON read (or none) per gate
// evaluation; `readIntent` never throws (a missing/corrupt file reads as null).
const { readIntent } = require('../../lib/restart-intent');
// the planned-restart marker writer,
// in the shared module the hook client reads, so both sides agree on the path and the shape.
const approvalHookMarkers = require('../../lib/approval-hook-markers');
const {
  inhibitorRefusalRow, inhibitorRefusalBody, inhibitorOverrideAccepted,
  parseOverrideInhibitors,
  // the Memda door's OWN verdict (a separate summarizer from `S.summarizeRestartGuard`), required
  // directly rather than threaded through `S` so the boot binding in server/init/03.js stays the CTM
  // door's alone.
  summarizeMemdaRestartGuard,
} = require('../../lib/restart-guard');
// The NON-BLOCKING restart warning — the pure decision (lib/relay-edge-refusal.js) over the three
// uplink facts (lib/pool-uplink-boot.js#relayLastLinkFacts). Both halves are guarded, so reading "would a
// restart cut this box's last relay link?" can never fail a restart verdict.
const { relayLastLinkWarning } = require('../../lib/relay-edge-refusal');
const { relayLastLinkFacts } = require('../../lib/pool-uplink-boot');
// the ONE owner predicate, plus its two pure record builders (the `interrupts` body an owner press
// returns and the `ownerOverride` field its ledger row carries).
const { ownerRestartPrincipal, bindLiveWebSocketServer, ownerInterrupts, ownerOverrideRecord } = require('../../lib/restart-owner');
// publish the process's ws server to the shared predicate (a THUNK, so it reads `S.wss` at call
// time -- the boot ladder assigns it after this module loads). The Memda door (lib/api/worktrees.js)
// has no `S`, so this is how it resolves the SAME sockets the CTM door does.
bindLiveWebSocketServer(() => S.wss);
// the (pair-protocol skew) fact the gate reports,
// read through the SAME shared reader server/parts/49-mcp-gateway.js serves as `pair_protocol.skew`.
const { readOnDiskPairProtocol } = require('@memda/shared/ctm-memda-pair-protocol');
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
const checkpointWal = require('./10-checkpoint-wal');
const golivePreflight = require('./12-golive-preflight');
const recordRuntime = require('./14-record-runtime');
const recentSession = require('./16-recent-session');
const scheduleRecent = require('./17-schedule-recent');
const markServer = require('./19-mark-server');
const readStored = require('./41-read-stored');
const refreshSession = require('./47-refresh-session');
const apiDiagnostics2 = require('./59-api-diagnostics-2');



// the age of this session's OPEN
// turn, in ms, or `null` when it has no open turn / its start is unknown (an unmeasurable turn never
// blocks). The open/closed answer is the SAME reader the UI uses (`_sessionHasOpenTurn`: the ledger
// verdict for a PTY session, the stream for a Memda tab); the start comes from the verdict's own turn
// (`lib/session-status-ledger.js#verdict` -> `turn.startedAt`), which is what makes the rule stateless
// and correct across restarts. A Memda tab owns no ledger, so its turn start reads as unknown.
function _openTurnAgeMs(session, now = Date.now()) {
  if (!markServer._sessionHasOpenTurn(session, now)) return null;
  const verdict = session && session.type !== 'memda' ? S._statusLedgerVerdict(session, now) : null;
  const startedAt = Number(verdict?.turn?.startedAt);
  if (!Number.isFinite(startedAt) || startedAt <= 0) return null;
  return Math.max(0, now - startedAt);
}

// `?open_turn_hold=0` -- the caller has
// already waited the per-ATTEMPT open-turn hold (lib/fleet-idle-restart.js bounds it at
// OPEN_TURN_HOLD_MS) and wants the young open turns it names cut instead of held. Read exactly as
// apiRestartCtm reads `force` below, and only the literal `0` waives: a garbage or missing value is
// "no waiver", so hold is what any ordinary caller gets.
function _openTurnHoldWaived(reqUrl) {
  return reqUrl.searchParams.get('open_turn_hold') === '0';
}

// own precondition, answered by the server so no caller has to re-derive it: "every blocker
// left is an open turn". A clear gate has no blockers at all, so the field is only meaningful -- and
// only written -- on the blocked body below; a pending create, a revive, a restore or any other
// blocker makes it false.
function _openTurnOnly(guard) {
  return guard.blockers.length > 0 && guard.blockers.every((entry) => entry && entry.reason === 'open_turn');
}

// `proxy` is the model-proxy verdict from
// oauthProxySupervisor.proxyPreflight() -- a LIVE probe, so only async callers can supply it
// (GET /api/restart/ctm/preflight does); the sync callers get the preflight's own default.
//
// `purpose` names WHICH door is asking. The default ('ctm') is the CTM-restart verdict every caller has
// always read. `purpose: 'memda'` is the Memda door's own verdict (lib/api/worktrees.js#_memdaSessionGuard):
// a Memda-only restart stops and respawns no CTM session process, so it does not block on a waiting prompt,
// a revive, a pending create, a boot restore, or a CTM host whose survival is unproven -- only on a turn
// that is running right now (which may be mid a Memda tool call). It dispatches to the separate
// `summarizeMemdaRestartGuard`, so the two doors' rules stay readable apart in one place.
// The NON-BLOCKING warning for THIS box's CTM restart, or []. Read only for the CTM door -- a
// Memda-only restart cuts no uplink. `relayLastLinkFacts()` reads the live pool uplink status and
// `relayLastLinkWarning` is the pure decision; both are guarded, so "would a restart cut the last relay
// link?" can never fail a restart verdict. The uplink is read off `S.poolUplink` -- the SAME handle
// `startPoolUplinkAtBoot` keeps (and the one `uplinkSummary` reads), defaulting to the process handle so
// a boot state that never set it still resolves the live uplink.
function _relayRestartWarnings() {
  try {
    const warning = relayLastLinkWarning(relayLastLinkFacts(S.poolUplink || undefined));
    return warning ? [warning] : [];
  } catch {
    return []; // expected: an unreadable uplink is "no warning", never a failed restart verdict
  }
}

function _restartGuardSnapshot(now = Date.now(), { proxy = null, force = false, openTurnHoldWaived = false, purpose = 'ctm' } = {}) {
  if (purpose === 'memda') {
    return summarizeMemdaRestartGuard(S.sessions.values(), {
      statusForSession: (session) => markServer._standupLiveStatusForSession(session, now),
      openTurnAgeMs: (session) => _openTurnAgeMs(session, now),
    });
  }
  return S.summarizeRestartGuard(S.sessions.values(), {
    // The NON-BLOCKING warning this box's own uplink produces (a restart that would cut its last
    // relay link). Never a block; the guard only carries it.
    warnings: _relayRestartWarnings(),
    // the caller's own `?force=true`. It widens only what the verdict RECORDS (a forced restart
    // cuts every open turn); it never changes a block decision here -- the call site is what bypasses
    // `blockingCount`, exactly as before.
    force,
    // the caller's own `?open_turn_hold=0`. The memoized verdict handed to `ledgerRestartAttempt`
    // then carries every open turn this attempt cuts, so the ledger row of a WAIVED restart is exactly
    // the record introduced -- no new ledger field, and no second copy of the decision.
    openTurnHoldWaived,
    statusForSession: (session) => markServer._standupLiveStatusForSession(session, now),
    isWaitingForInput: (session) => completeRestore._isServerWaitingForInput(session.id, session, now),
    isBlockingWaitingForInput: (session) => markServer._restartGuardBlocksWaitingForInput(session.id, session, now),
    waitingReasonForSession: (session) => markServer._standupWaitingReason(session.id, session),
    // reuse the existing hosted-session discriminator
    // `_sessionIsHosted`, defined above at _quiesceSessionsForProcessExit) --
    // do not redefine it here.
    isHostedSession: refreshSession._sessionIsHosted,
    // survival is EVIDENCE, read per host
    // by `hostSurvivalEvidence` (a kernel read of the kill boundary -- the host's cgroup under
    // systemd, its PGID under launchd). A hosted session whose survival is PROVEN never blocks on status
    // and carries its young open turn; a non-hosted session has no host to survive, so it is
    // unproven by construction (the callback is never consulted for it -- the summarizer enforces that).
    hostSurvival: (session) => refreshSession._sessionIsHosted(session)
      ? S.hostSurvivalEvidence(session?.ptyProcess?.hostPid)
      : { proven: false, why: 'not_hosted', basis: 'none', hostPid: null },
    // as narrowed by the open-turn hold covers only UNPROVEN survival -- a
    // hosted lane whose host is PROVEN to survive is carried, not held. The bound (OPEN_TURN_HOLD_MS) is
    // what protects the residual the proof cannot reach: an unproven host (a failed scope move, an
    // unread pgid, a non-hosted session) is held exactly as before.
    openTurnAgeMs: (session) => _openTurnAgeMs(session, now),
    // this snapshot IS the verdict `ledgerRestartAttempt` writes beside the requester and force
    // fields on the restart ledger's `requested` row, so `openTurnsCut` above is what makes "was 10
    // minutes right?" answerable from the ledger instead of from guesswork.
    preflight: S._computeRestartPreflight({ sessions: S.sessions.values(), sessionHostManager: S.sessionHostManager, isHosted: refreshSession._sessionIsHosted, isRunning: (s) => !!s.ptyProcess, isExited: (s) => markServer._standupLiveStatusForSession(s, now) === 'exited', hostCodeDiffers: (hostId) => !!S.sessionHostManager?.hostCodeDiffersFromDisk?.(hostId), proxy }), // loaded code vs disk; proxy verdict
    // a create that has not produced a session row yet. Both sources are
    // read on EVERY snapshot (never memoized) -- the lease expires on its own, and the job map is
    // pruned by _pruneWorktreeCreateJobs. `_worktreeCreateJobs` is declared const further up the
    // module but this function only runs on a request, long after module evaluation, so there is
    // no TDZ here (the Map is empty until the first create anyway).
    pendingCreates: [
      // boot restore is invisible work with no session row yet -- exactly like a create lease -- so
      // it rides the same verbatim-append channel (lib/restart-guard.js:118). `S._restoreInProgress`
      // is true from module init (server/init/11.js) until restore completes, so every caller (fleet
      // apply, hosted release switch, UI) sees a 409 instead of interrupting the boot. Its `kind` is
      // deliberately NOT 'create_in_progress': the create-only computations below must not count it.
      ...(S._restoreInProgress === true ? [{ id: 'boot-restore', kind: 'restore_in_progress' }] : []),
      ...(S.activeCreateIntent() ? [{ id: 'create-intent', kind: 'create_in_progress', ...S.activeCreateIntent() }] : []),
      ...[...S._worktreeCreateJobs.values()].filter((j) => !['succeeded', 'failed', 'cancelled'].includes(j.status))
        .map((j) => ({ id: 'worktree-job:' + j.id, kind: 'create_in_progress', jobId: j.id })),
    ],
  });
}

// (a restart can SIGKILL a mid-`VACUUM INTO` backup): the online backup runs its native
// `VACUUM INTO` on a worker thread, and `worker.terminate()`
// cannot interrupt that native call -- so a restart's `process.exit(42)` blocks on the joined thread until
// the call returns, the watchdog sees /livez fail, and only SIGKILL ends it, leaving a half-written set.
// The runner publishes a read-only snapshot (lib/online-backup-worker-client.js#inFlightInfo); this is its
// one reader. `null` means "no backup in flight" and changes nothing: an absent runner (a unit-test `S`,
// a boot before server/init/05.js) is null by construction.
function _backupInFlightInfo() {
  const runner = S.runOnlineDbBackup;
  if (!runner || typeof runner.inFlightInfo !== 'function') return null;
  const info = runner.inFlightInfo();
  if (!info) return null;
  const startedAt = Number(info.startedAt);
  const deadlineAt = Number(info.deadlineAt);
  if (!Number.isFinite(startedAt) || !Number.isFinite(deadlineAt)) return null;
  return { startedAt, deadlineAt, label: String(info.label || ''), budgetMs: Number(info.budgetMs), ts: info.ts || null, tag: info.tag || null };
}

// (bounded restart wait): a respawned run brings a NEW deadline, so before this bound an
// owner-approved restart could be refused for hours. After `CTM_RESTART_BACKUP_MAX_WAIT_MS` (default
// 30 min) of the SAME run being refused, the backup stops blocking: the restart proceeds and the run is
// recorded `abandoned` in the durable ledger. The wait is measured from the FIRST refusal for the
// current run, keyed by its `startedAt`; both doors (the update gate and the restart itself) share it,
// so their `wait_bound_at` agree.
const DEFAULT_RESTART_BACKUP_MAX_WAIT_MS = 30 * 60 * 1000;

function _restartBackupMaxWaitMs() {
  const n = Number(process.env.CTM_RESTART_BACKUP_MAX_WAIT_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_RESTART_BACKUP_MAX_WAIT_MS;
}

let _backupBlocked = null;

function _backupWaitState(info, now) {
  if (!_backupBlocked || _backupBlocked.startedAt !== info.startedAt) {
    _backupBlocked = { startedAt: info.startedAt, firstRefusedAt: now };
  }
  const maxWaitMs = _restartBackupMaxWaitMs();
  const waitBoundAt = _backupBlocked.firstRefusedAt + maxWaitMs;
  return { firstRefusedAt: _backupBlocked.firstRefusedAt, waitBoundAt, maxWaitMs, expired: now >= waitBoundAt };
}

// Tests only: drop the per-run wait record so one case cannot leak into the next.
function _resetBackupWaitForTests() {
  _backupBlocked = null;
}

// How long a refused caller should wait before retrying: the rest of the run's own budget, floored at
// 60 s (never hot-loop) and capped at 3600 s (never tell a caller to sleep past one retry window, even
// when the run carries the 6 h cap), and never past the restart wait bound. A deadline that cannot be
// read floors to 60 s.
function _backupRetryAfterS(deadlineAt, now, waitBoundAt) {
  const remainingMs = Number(deadlineAt) - now;
  let seconds = Number.isFinite(remainingMs) ? Math.min(3600, Math.max(60, Math.ceil(remainingMs / 1000))) : 60;
  const boundMs = Number(waitBoundAt) - now;
  if (Number.isFinite(boundMs)) seconds = Math.min(seconds, Math.max(60, Math.ceil(boundMs / 1000)));
  return seconds;
}

// The `backup` object both doors publish for the same run -- `started_at`/`deadline_at` in ISO so a log
// line and a JSON body name the same instants, plus `retry_after_s` and the bounded-wait instant.
function _backupBlocker(info, now, waitState) {
  return {
    backup: {
      started_at: new Date(info.startedAt).toISOString(),
      deadline_at: new Date(info.deadlineAt).toISOString(),
      label: info.label,
      ...(waitState ? { wait_bound_at: new Date(waitState.waitBoundAt).toISOString() } : {}),
    },
    retry_after_s: _backupRetryAfterS(info.deadlineAt, now, waitState && waitState.waitBoundAt),
  };
}

// A bounded-wait duration, humanized: minutes once it reaches a minute, otherwise seconds (so a
// sub-minute bound never renders as the useless "(0 min)").
function _humanizeWaitBound(ms) {
  const n = Number(ms);
  const safe = Number.isFinite(n) && n > 0 ? n : 0;
  if (safe >= 60 * 1000) return `${Math.round(safe / 60000)} min`;
  return `${Math.max(1, Math.round(safe / 1000))} s`;
}

/** the `server-restarting` notice also has to reach the CONTROL links THIS process dialed (`S._links` — the
 * hub is their client, so they are not in `S.wss`). A peer whose only link to this hub is the one the
 * hub dialed would otherwise see it die as a bare 1006 and read a planned restart as a crash.
 * Lazy `require` (this module is a `lib/**` peer already loaded at boot; keeping it off the top of the
 * file matches 47-refresh-session.js's own cycle note) and never throws — a fault here must not break
 * the restart teardown.
 */
function _announceOutboundRestart() {
  try {
    require('../../lib/remote-machine-link').announceToOutboundLinks({ type: 'server-restarting' });
  } catch (error) {
    if (S.errorSink && typeof S.errorSink.report === 'function') S.errorSink.report('restart:announce-outbound-links', error);
  }
}

/** the same 1012 / 'CTM restart' the browser sockets get, on the
 * CONTROL links this process dialed — so a peer holding only the hub's dialled link reads the same
 * planned restart. The returned promise is folded into the existing `ws-close:await` below. Never
 * throws (a require fault resolves immediately), so it can never hold the restart teardown open.
 */
function _closeOutboundLinksForRestart() {
  try {
    return require('../../lib/remote-machine-link').closeOutboundLinksForShutdown({ code: 1012, reason: 'CTM restart' });
  } catch (error) {
    if (S.errorSink && typeof S.errorSink.report === 'function') S.errorSink.report('restart:close-outbound-links', error);
    return Promise.resolve();
  }
}

// the sentence the restart refusal carries. Named once so the API door and any reader agree on it.
function _backupRefusalMessage(info, waitState) {
  const bound = waitState
    ? ` If nothing changes, this block expires at ${new Date(waitState.waitBoundAt).toISOString()} (${_humanizeWaitBound(waitState.maxWaitMs)}), and the restart then proceeds, abandoning the run.`
    : '';
  return `Blocked: the daily database backup is running (started ${new Date(info.startedAt).toISOString()}, `
    + `budget ends ${new Date(info.deadlineAt).toISOString()}). A restart now cannot stop its VACUUM INTO: the `
    + 'exit hangs until the watchdog SIGKILLs CTM and the backup set is destroyed. Retry after it finishes, '
    + `or pass ?abandon_backup=true to restart anyway.${bound}`;
}

// the run is about to be cut mid-`VACUUM INTO` by the bound expiring. Record it `abandoned` in the
// ledger (best-effort; never throws and never blocks the restart) and say so once, loudly.
function _abandonBackupForBound(info, waitState) {
  const ts = info.ts ? `${info.ts}${info.tag || ''}` : '-';
  console.error(`[backup] abort: restart wait bound (${_humanizeWaitBound(waitState.maxWaitMs)}) reached; abandoning daily run ${ts}`);
  try {
    const runner = S.runOnlineDbBackup;
    if (runner && typeof runner.abandonInFlight === 'function') {
      Promise.resolve(runner.abandonInFlight({ reason: 'restart wait bound', waitBoundMs: waitState.maxWaitMs })).catch(() => {});
    }
  } catch { /* never block the restart on the ledger record */ }
}

// The CTM door's restart-inhibitor admission: "is some declared piece of work holding CTM restarts,
// and would THIS restart interrupt it?". Consulted (a) by restartCtmInProcess, so it covers every
// caller -- the HTTP door, the script, the UI's force=true, and the watchdog, which records the
// override instead of being refused -- and (b) by the update gate via injected readers.

/** the registry dir this CTM instance reads. `CTM_RESTART_INHIBITOR_DIR` wins (tests pin it). */
function _inhibitorRegistryDir() {
  return restartInhibitors.registryDir({ env: process.env, dataDir: getDataDir() });
}

/** a `build` hold covers a CTM restart only when the restarted CTM would boot a DIFFERENT build
 * than the running one -- the on-disk HEAD against `_bootBuildSha`. `headSha` is what the API path
 * already read (lib/validated-boot.js) and is threaded through `restartCtmInProcess`; a caller with no
 * sha at all (the watchdog, a crash path) reads as `buildChange = true`, which PROTECTS the declared
 * reader rather than skipping its hold. The prefix compare both ways absorbs the short-vs-full sha
 * mismatch (`a1b2c3d` vs `a1b2c3d4e5f6...`), the same idiom lib/fleet-idle-restart.js#readyzSha uses.
 */
function _ctmBuildChange(headSha, bootSha) {
  const head = String(headSha || '').trim();
  const boot = String(bootSha || '').trim();
  if (!head || !boot) return true;
  return !(head.startsWith(boot) || boot.startsWith(head));
}

/** a session-tied hold covers a restart only while that session's host survival is NOT proven.
 * This is the SAME evidence `_restartGuardSnapshot`'s `hostSurvival` option reads (a kernel read of
 * the kill boundary, lib/restart-guard.js#sessionSurvivalEvidence), read per id here because the
 * registry entry names a session id and nothing else -- so the door and the session blocker can never
 * disagree about whether a session survives.
 */
function _inhibitorSurvivalProven(sessionId) {
  const id = String(sessionId == null ? '' : sessionId);
  if (!id || !S.sessions || typeof S.sessions.get !== 'function') return false;
  const session = S.sessions.get(id);
  if (!session) return false;
  try {
    if (!refreshSession._sessionIsHosted(session)) return false;
    const evidence = typeof S.hostSurvivalEvidence === 'function'
      ? S.hostSurvivalEvidence(session.ptyProcess && session.ptyProcess.hostPid)
      : null;
    return !!(evidence && evidence.proven === true);
  } catch (error) {
    /* expected: an unreadable survival probe is UNPROVEN -- a hold is never released on a read failure */
    void error;
    return false;
  }
}

/** the inhibitor verdict for ONE CTM restart attempt. Never throws; the door reads
 * `behavior` (`'refuse'` | `'proceed'`), `covering`, `invalid`, `buildChange` and `recordedIds`.
 * * `force=true` is deliberately NOT consulted: deciding fact is that the standard restart
 *     command passes `force=true` routinely, so a force-waivable block would prevent nothing.
 * * a requester whose `source` is `'self-watchdog'` is a RECOVERY door -- a wedged CTM serves
 *     no session, so it proceeds and records the override instead of converting a stall into an outage.
 * * an invalid registry row is reported once per attempt and never holds on its own.
 */
function _inhibitorAdmissionCtm(o, { now = Date.now() } = {}) {
  const buildChange = _ctmBuildChange(o && o.headSha, S._bootBuildSha);
  const dir = _inhibitorRegistryDir();
  // Two bounded registry reads over a handful of files (one for the invalid rows reports once per
  // attempt, one for the verdict) -- the SAME pattern the Memda door already uses, never a hot path.
  const invalid = restartInhibitors.listSync({ dir, now })
    .filter((row) => row.state === 'invalid')
    .map((row) => ({ file: row.file, error: row.error }));
  const covering = restartInhibitors.coveringSync({ kind: 'ctm', buildChange }, {
    dir, now, survivalProven: _inhibitorSurvivalProven,
  });
  if (invalid.length) {
    console.error(`[restart] inhibitor registry entry invalid: ${invalid.map((row) => `${row.file}: ${row.error}`).join('; ')}`);
  }
  const base = { covering, invalid, buildChange };
  if (covering.length === 0) return { ...base, behavior: 'proceed', recordedIds: [], recovery: false };
  // an OWNER restart overrides every covering hold -- it is the owner's box, and
  // the owner pressing restart is exactly the authority a declared hold defers to. `o.owner` is set
  // ONLY by apiRestartCtm from `ownerRestartPrincipal` (never a body/query/header), so this branch is
  // unreachable for any caller that merely claims to be the owner.
  if (o && o.owner && typeof o.owner === 'object') {
    return { ...base, behavior: 'proceed', recordedIds: covering.map((entry) => entry.id), recovery: false, ownerOverride: true };
  }
  if (o && o.requester && o.requester.source === 'self-watchdog') {
    return { ...base, behavior: 'proceed', recordedIds: covering.map((entry) => entry.id), recovery: true };
  }
  const accepted = inhibitorOverrideAccepted(covering, o && o.overrideInhibitors);
  if (accepted) return { ...base, behavior: 'proceed', recordedIds: accepted, recovery: false };
  return { ...base, behavior: 'refuse', recordedIds: [], recovery: false };
}

/** `inhibitors()` seam: the covering list for `{kind:'ctm', buildChange}`, read ASYNC because the
 * gate's `compute()` is async and the on-disk HEAD read is. `buildChange` comes from the SAME
 * `validatedBootVerdict` the HTTP door already reads; an unreadable HEAD degrades to `true` (protect
 * the reader) and a failed read never throws onto a poll. Never rejects -- the DOOR re-checks inside
 * `restartCtmInProcess`, so a gate that could not read can never let a hold through.
 */
async function _restartGateInhibitors(now = Date.now()) {
  let buildChange = true;
  try {
    const verdict = await validatedBoot.validatedBootVerdict({
      repoRoot: validatedBoot.resolveInstanceRepoRoot(S.__dirname),
      runGit: S._validatedBootRunGit,
    });
    buildChange = _ctmBuildChange(verdict && verdict.head, S._bootBuildSha);
  } catch (error) {
    /* expected: an unreadable on-disk HEAD is buildChange=true -- the protective default, never a throw
       onto a gate poll */
    void error;
  }
  const covering = restartInhibitors.coveringSync({ kind: 'ctm', buildChange }, {
    dir: _inhibitorRegistryDir(), now, survivalProven: _inhibitorSurvivalProven,
  });
  return covering.map(inhibitorRefusalRow);
}

async function apiInstanceUpdateGate(req, res) {
  // this gate is the reader the idle-restart wait polls, so it is where the per-attempt
  // hold is observed and waived. `open_turn_hold=0` is a caller that has already waited the bound.
  const reqUrl = new URL(req.url || '/', 'http://localhost');
  const now = Date.now();
  const guard = _restartGuardSnapshot(now, { openTurnHoldWaived: _openTurnHoldWaived(reqUrl) });
  // fleet-apply asks this gate before it restarts, so the in-flight backup is reported here too --
  // a clear gate would otherwise read as "safe to restart" while every restart would hang and be SIGKILLed.
  const backupInfo = _backupInFlightInfo();
  // the same bounded wait as the restart door — after the bound the backup no longer blocks.
  const backupWait = backupInfo ? _backupWaitState(backupInfo, now) : null;
  const backupBlocks = !!(backupInfo && !backupWait.expired);
  // the read-only gate is served ADDITIVELY -- every key above keeps its exact
  // value and meaning, because fleet-apply waits on `ok`/`gate`/`reason` (tools/fleet-apply.js).
  const restartGateValue = await readRestartGate();
  // the inhibitor blocker rides the SAME gate verdict every planned door already polls, so a
  // hold is reported here in order (`restart_inhibited` between backup and sessions). Reading it
  // off `restart_gate` (not recomputing) is what keeps this body and the gate from disagreeing.
  const inhibitorBlocker = (restartGateValue && restartGateValue.ctm && Array.isArray(restartGateValue.ctm.blockers))
    ? (restartGateValue.ctm.blockers.find((entry) => entry && entry.code === 'restart_inhibited') || null)
    : null;
  const ok = guard.blockingCount === 0 && !backupBlocks && !inhibitorBlocker;
  // a caller that only sees "blocked" retries in a minute and waits out an
  // expiring create lease; a caller that sees a live session has real work hanging. Split the two
  // so the repo-root fleet-apply script can tell them apart without parsing blocker rows.
  const pendingCreates = guard.blockers.filter((b) => b && b.kind === 'create_in_progress').length;
  // boot restore is its own state, not "idle" -- a caller that sees a restore should
  // wait for it rather than retry against an expiring create lease. Both counts are filtered by
  // `kind`, so the restore blocker never inflates `pending_creates`, and a mixed restore+create
  // gate keeps the existing fallback reason (only one of the two can equal blockingCount).
  const restoring = guard.blockers.filter((b) => b && b.kind === 'restore_in_progress').length;
  const onlyRestore = !ok && restoring === guard.blockingCount;
  const onlyCreates = !ok && !onlyRestore && pendingCreates === guard.blockingCount;
  res.writeHead(ok ? 200 : 409, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    ok,
    gate: ok ? 'clear' : 'blocked',
    // the backup block outranks the session reasons -- it is the one blocker no `?force=true` waives.
    // `restart_inhibited` follows it and precedes the session reasons, the order fixes.
    reason: backupBlocks
      ? 'backup_in_progress'
      : (inhibitorBlocker
        ? 'restart_inhibited'
        : (ok ? 'no_blocking_sessions' : (onlyRestore ? 'restore_in_progress' : (onlyCreates ? 'create_in_progress' : 'active_sessions_would_be_interrupted')))),
    // Additive: only present while a backup runs and still blocks, and then it is why the gate is blocked.
    ...(backupBlocks ? _backupBlocker(backupInfo, now, backupWait) : {}),
    // Additive: only present while a hold is live, and then it names the holders and the waiver.
    ...(inhibitorBlocker ? { inhibitors: inhibitorBlocker.inhibitors, override_parameter: 'override_inhibitors' } : {}),
    restore_in_progress: restoring > 0,
    active_sessions: guard.blockingCount,
    // written on the BLOCKED body only -- it describes the blockers (`gate:'clear'`
    // already says there are none), and it is own precondition, so a caller that has waited the
    // hold knows the attempt may proceed without re-deriving "all of these are open turns".
    ...(ok ? {} : { open_turn_only: _openTurnOnly(guard) }),
    pending_creates: pendingCreates,
    blocking_sessions: guard.blockers.slice(0, 20),
    restorable_sessions: guard.restorableCount,
    total_sessions: guard.totalCount,
    required_for: ['ctm-update apply', 'hosted release switch', 'ctm restart'],
    restart_gate: restartGateValue,
  }));
}

/**
 * The NON-BLOCKING warnings a CTM restart verdict carries, and whether THIS attempt still owes an
 * ack for one (the relay is refusing new connections and this box reaches the coordinator only through the
 * relay, so a restart may leave it offline). A warning is a CONFIRM, never a BLOCK: no `force`, no session
 * guard. Every caller -- an OWNER press included, since the owner is the person the warning exists for --
 * must acknowledge each warning by code (`?ack_warnings=relay_last_link`) before the restart proceeds;
 * only the self-restart watchdog (a RECOVERY door that serves a wedged box) never waits. The caller checks
 * it AFTER every block, so a real block always keeps its precedence.
 * @returns {{ unackedWarnings: object[], warningDefers: boolean }}
 */
function _warningVerdict(guard, o, method) {
  const warnings = Array.isArray(guard.warnings) ? guard.warnings : [];
  const ackWarnings = new Set((Array.isArray(o.ackWarnings) ? o.ackWarnings : []).map((value) => String(value)));
  const unackedWarnings = warnings.filter((entry) => entry && !ackWarnings.has(String(entry.code)));
  return { unackedWarnings, warningDefers: unackedWarnings.length > 0 && method !== 'self-watchdog' };
}

/**
 * The 409 `restart_needs_ack` CONFIRM the door answers when a non-blocking warning is unacknowledged
 * -- the restart is NOT refused, it needs the owner's acknowledgement. `needsAck:true` + `warnings` is the
 * shape the desktop banner, the phone notice and bin/restart-ctm.sh all read; the SAME request with
 * `?ack_warnings=<codes>` proceeds. The error code deliberately does NOT start with `Blocked:` — this is
 * not the session guard.
 */
function _warningAckResponse(unackedWarnings, restartReceipt) {
  return {
    accepted: false,
    restartId: restartReceipt.restartId,
    status: 409,
    body: {
      ok: false,
      error: 'restart_needs_ack',
      needsAck: true,
      warnings: unackedWarnings.map((entry) => ({ code: String(entry.code), title: String(entry.title || ''), detail: String(entry.detail || '') })),
      restart_id: restartReceipt.restartId,
    },
  };
}

/**
 * The 409 a live session guard answers with, naming WHAT would really be interrupted and WHY from the
 * blockers' own `why_text` (lib/restart-guard.js `restartBlockerWhyText`). When the ONLY thing holding the
 * restart is an expiring create lease / a non-terminal worktree job, or a boot restore, it says so --
 * "N running/waiting sessions would be interrupted" is actively misleading there (those are not the
 * sessions holding the restart). A session whose host is PROVEN to survive is not a blocker at all, so
 * nothing that simply continues after the restart appears here. `?force=true` is unchanged: it takes the
 * committed path instead of this refusal.
 */
function _sessionBlockResponse(guard, restartReceipt) {
  const pendingCreates = guard.blockers.filter((b) => b && b.kind === 'create_in_progress').length;
  const restoring = guard.blockers.filter((b) => b && b.kind === 'restore_in_progress').length;
  const onlyRestore = restoring === guard.blockingCount;
  const onlyCreates = !onlyRestore && pendingCreates === guard.blockingCount;
  const noun = guard.blockingCount === 1 ? 'session' : 'sessions';
  return {
    accepted: false,
    restartId: restartReceipt.restartId,
    status: 409,
    body: {
      ok: false,
      error: onlyRestore
        ? 'Blocked: CTM is still restoring sessions after boot. Use ?force=true to override, or retry when restore completes.'
        : onlyCreates
          ? 'Blocked: a session is being created on this machine (create-intent lease or worktree job). Use ?force=true to override, or retry in a minute.'
          : `Blocked: ${guard.blockingCount} ${noun} would really be interrupted (sessions whose host survives the restart are not counted): ${guard.blockers.slice(0, 5).map((b) => `${b.label || b.id} — ${b.why_text}`).join('; ')}. Use ?force=true to override, or wait for the blocking work to settle.`,
      active_sessions: guard.blockingCount,
      pending_creates: pendingCreates,
      blocking_sessions: guard.blockers.slice(0, 10),
      restorable_sessions: guard.restorableCount,
      total_sessions: guard.totalCount, preflight: guard.preflight,
      restart_id: restartReceipt.restartId,
    },
  };
}

// the ONE guarded restart. Both
// POST /api/restart/ctm (the thin HTTP wrapper below) and the self-restart watchdog call it — the
// watchdog in-process, never as an HTTP request to itself, never process.kill/launchctl/systemctl, and
// never process.exit directly. It touches no `req`/`res`: the HTTP caller owns the wire, this
// owns the restart. It never throws for a refusal; it returns the verdict.
/** @param {object} o
 * @param {string}  o.reason            ledger reason, e.g. 'api-restart' | 'self-restart:fd_exhausted'
 * @param {'api'|'script-api'|'self-watchdog'} o.method
 * @param {object}  o.requester         ledger requester ({source:'self-watchdog', pid} for the watchdog)
 * @param {boolean} [o.force=false]
 * @param {boolean} [o.abandonBackup=false] the ONE waiver of the in-flight-backup block; `force`
 *   does not waive it, because the standard restart command passes `force=true`
 * @param {string[]} [o.overrideInhibitors=[]]: the ONE waiver of the restart-inhibitor
 *   block -- it must name EVERY covering id, and `force` does not waive that block at all
 * @param {boolean} [o.openTurnHoldWaived=false]
 * @param {object}  [o.request]         bounded ledger detail ({ verdict, evidenceId } for the watchdog)
 * @param {string} [o.headSha] on-disk HEAD the gate checked (API path); recorded on the `requested` row
 * @param {object} [o.validatedBoot] `{ verdict, validated }` (API path); recorded on the `requested` row
 * @returns {{ accepted: true, restartId: string, guard: object } |
 *           { accepted: false, restartId: string, status: 409, body: object }}
 */
function restartCtmInProcess(o = {}) {
  const method = o.method === 'self-watchdog' ? 'self-watchdog' : (o.method || 'api');
  // an OWNER
  // restart overrides every BLOCK -- the session guard (`force`), a running backup (`abandon_backup`), and
  // every covering inhibitor hold -- so it is never HELD by one. `o.owner` is set ONLY by apiRestartCtm
  // from `ownerRestartPrincipal` -- never from the body, the query, or a header -- so it is a
  // server-owned licence, not a caller's claim. It does NOT waive a restart warning: the owner's own
  // desktop/phone Restart button is the caller the warning exists for, so an unacknowledged warning still
  // confirms (409 `restart_needs_ack`) for an owner press too. When `o.owner` is UNSET every path, body,
  // status and ledger row in this function is byte-for-byte what it was before.
  const owner = o.owner && typeof o.owner === 'object' && o.owner.via ? o.owner : null;
  const force = o.force === true || owner !== null;
  // the owner takes the existing abandon_backup path, as if `abandon_backup=true` had been passed.
  const abandonBackup = o.abandonBackup === true || owner !== null;
  const now = Date.now();
  // the snapshot learns whether this attempt is forced, so the verdict it hands the ledger
  // records every open turn a forced restart cuts. The block decision below is unchanged.
  // the same attempt may also arrive having waited out the open-turn hold. It is the SAME
  // snapshot, so the verdict the ledger records below carries the turns this waived attempt cuts, and
  // the `blocked` flag it writes stays `guard.blockingCount > 0 && !force` -- a waived attempt that
  // cuts open turns only is not a blocked attempt.
  const guard = _restartGuardSnapshot(now, { force, openTurnHoldWaived: o.openTurnHoldWaived === true });
  // The warnings this verdict carries and whether this attempt still owes an ack for one.
  const { unackedWarnings, warningDefers } = _warningVerdict(guard, o, method);
  // ("the check lives inside restartCtmInProcess, not in the HTTP wrapper"): the
  // inhibitor admission is computed BEFORE the ledger row so an accepted override (or a recovery
  // door) rides the SAME `requested` row the attempt writes -- "the override is ledgered with
  // the requester". The row is then written BEFORE any refusal, exactly as the backup block does.
  const inhibitorAdmission = _inhibitorAdmissionCtm(o, { now });
  // the daily online backup holds a native `VACUUM INTO` on a worker thread that
  // `worker.terminate()` cannot interrupt, so the teardown's `process.exit(42)` cannot complete while it
  // runs — the watchdog then SIGKILLs CTM and the half-written set is lost. `force=true` does NOT waive
  // this (the standard restart command passes it, so a force-waivable block would prevent nothing); only
  // an explicit `?abandon_backup=true` does. Read here (a plain read) so the ledger row below can record
  // what an owner restart overrode; the refusal itself is unchanged and stays below.
  const backupInfo = _backupInFlightInfo();
  // the bounded wait. Before the bound the refusal stands; once it expires the backup no longer
  // blocks and the run is recorded `abandoned` before teardown (below).
  const backupWait = backupInfo ? _backupWaitState(backupInfo, now) : null;
  // which guard REFUSES this attempt, if any -- carried onto the `requested` row so a
  // refused press' receipt reads `inhibited` instead of a perpetual `in_progress`. An owner attempt
  // refuses nothing, so it is null there; the order is the door's own (backup, hold, sessions).
  const backupBlocks = !!(backupInfo && !abandonBackup && !backupWait.expired);
  const inhibitorRefuses = inhibitorAdmission.behavior === 'refuse';
  const sessionBlocks = guard.blockingCount > 0 && !force;
  // The row names the door that ACTUALLY refuses, in the door's own order (backup, inhibitor, sessions,
  // warning). An owner press bypasses the session block (`force`) and the inhibitor/backup blocks, so it
  // reaches `warning_ack` or commits; a non-owner that hits a real block keeps that block's own name.
  const blockedBy = backupBlocks
    ? 'backup'
    : (inhibitorRefuses ? 'inhibitor' : (sessionBlocks ? 'sessions' : (warningDefers ? 'warning_ack' : null)));
  // the owner attempt's licence, recorded on the SAME `requested` row the attempt writes. A DEFERRED
  // attempt overrode nothing and committed nothing, so it carries NO owner licence -- the SAME shape the
  // non-owner deferral writes (`blockedBy` names the block, `ownerOverride` is null). Only an owner
  // attempt that reaches the committed path records what it overrode.
  const ownerOverride = owner && !warningDefers
    ? ownerOverrideRecord({
      via: owner.via,
      sessions: guard.blockers.map((entry) => entry && entry.id).filter(Boolean),
      inhibitors: inhibitorAdmission.recordedIds,
      backup: !!(backupInfo && !backupWait.expired),
    })
    : null;
  const ledgerRequest = inhibitorAdmission.recordedIds.length
    ? { ...(o.request && typeof o.request === 'object' ? o.request : {}), inhibitorsOverridden: inhibitorAdmission.recordedIds }
    : o.request;
  // ledgered before acting. The caller's own `method`/`requester`/`request`/`reason` ride into
  // the row (lib/restart-ledger.js#ledgerRestartAttempt); the HTTP wrapper builds the first three the
  // same way it always has, and the watchdog supplies { source: 'self-watchdog', pid: process.pid }.
  const restartReceipt = S._restartLedger.ledgerRestartAttempt({
    guard, force, build: S._bootBuildSha, method,
    // the owner's proof is recorded ON the requester too (`requester.owner = { via }`), so the
    // attempt is attributable as the owner's everywhere the requester is read.
    requester: owner ? { ...(o.requester || {}), owner: { via: owner.via } } : o.requester,
    request: ledgerRequest, reason: o.reason, blockedBy, ownerOverride,
    // (validated-boot): the on-disk HEAD + verdict, threaded through so the `requested` row
    // records them (absent for the watchdog/crash paths, which recover a wedged/dead box and are
    // deliberately never gated).
    headSha: o.headSha, validatedBoot: o.validatedBoot,
  });
  if (backupBlocks) {
    const blocker = _backupBlocker(backupInfo, now, backupWait);
    console.error(`[restart] refused: backup_in_progress started ${new Date(backupInfo.startedAt).toISOString()} `
      + `deadline ${new Date(backupInfo.deadlineAt).toISOString()} label=${backupInfo.label}`);
    return {
      accepted: false,
      restartId: restartReceipt.restartId,
      status: 409,
      body: {
        ok: false,
        error: 'backup_in_progress',
        message: _backupRefusalMessage(backupInfo, backupWait),
        backup: blocker.backup,
        retry_after_s: blocker.retry_after_s,
        restart_id: restartReceipt.restartId,
      },
    };
  }
  // a live declared hold refuses the restart, AFTER the backup block and BEFORE
  // the session block. `force=true` does NOT waive it -- deciding fact is that the standard
  // restart command and agents pass `force=true` routinely, so a force-waivable block prevents
  // nothing; the ONE waiver is `override_inhibitors` naming every covering id. The refusal is written
  // after the ledger row above, so a refused attempt stays attributable exactly like the backup block.
  if (inhibitorAdmission.behavior === 'refuse') {
    console.error(`[restart] refused: restart_inhibited by ${inhibitorAdmission.covering.map((entry) => `${entry.id}(${entry.reason})`).join(', ')}`);
    return {
      accepted: false,
      restartId: restartReceipt.restartId,
      status: 409,
      body: inhibitorRefusalBody({
        covering: inhibitorAdmission.covering,
        invalid: inhibitorAdmission.invalid,
        buildChange: inhibitorAdmission.buildChange,
        restartId: restartReceipt.restartId,
      }),
    };
  }
  if (guard.blockingCount > 0 && !force) {
    return _sessionBlockResponse(guard, restartReceipt);
  }
  // The warning-ack CONFIRM (see `_warningVerdict` / `_warningAckResponse`) — the LAST door, so a
  // real block above always keeps its precedence. The restart is NOT refused; it awaits the ack.
  if (warningDefers) {
    console.warn(`[restart] deferred: needs ack for ${unackedWarnings.map((entry) => entry.code).join(',')}`);
    return _warningAckResponse(unackedWarnings, restartReceipt);
  }

  // The restart is now COMMITTED (it passed both the session guard above and the backup block). If the
  // caller explicitly overrode a running backup, say so once here — on the committed path only, never for
  // an attempt the session guard then refused — so an abandoned run is attributable in the log.
  if (backupInfo) {
    if (abandonBackup === true) {
      console.warn(`[restart] abandoning in-flight backup started ${new Date(backupInfo.startedAt).toISOString()} (abandon_backup=true)`);
    } else if (backupWait && backupWait.expired) {
      // The bound, not an explicit flag, waived the block: record the run `abandoned` before teardown.
      _abandonBackupForBound(backupInfo, backupWait);
    }
  }

  // the self-restart watchdog is a
  // RECOVERY door -- a wedged CTM serves no session, so refusing would convert a stall into an outage.
  // It therefore proceeds, but the override is recorded as its own ledger row, reason
  // `inhibitor_overridden_by_recovery`, with the ids it waived. Best-effort: a ledger write must never
  // block a recovery restart.
  if (inhibitorAdmission.recovery) {
    try {
      S._restartLedger.appendRestartLedgerEntry({
        method, requester: o.requester, reason: 'inhibitor_overridden_by_recovery', force, build: S._bootBuildSha,
        guardVerdict: { blocked: false, blockers: [] },
        restartId: restartReceipt.restartId,
        request: { inhibitorsOverridden: inhibitorAdmission.recordedIds },
      });
    } catch (error) { S.errorSink.report('restart:inhibitor-override-ledger', error); }
  }

  // No bash watcher — launchd KeepAlive handles restart on non-zero exit.
  // (Detached bash kill-0 loops trip endpoint-security behavioral detection.)

  // the restart is COMMITTED, so stop the
  // self-restart watchdog before teardown starts — its probe timer must not fire against a process that
  // is tearing itself down, and stopping here covers the API/script paths as well as the watchdog's own
  // (which already stops itself on an accepted restart). Idempotent, and a no-op when the watchdog was
  // never built (WATCH off, dev/test without the opt-in, or a boot that never bound a listener).
  try {
    if (typeof S._selfRestartWatchdog !== 'undefined') S._selfRestartWatchdog.stop?.();
  } catch (error) { S.errorSink.report('restart:self-restart-watchdog-stop', error); }

  // announce the planned restart
  // to in-flight hook calls BEFORE the clients are told, so a Bash hook call landing in the 3-10 s window
  // waits for the successor instead of giving up at the 2 s probe. Writes atomically; a failure logs one
  // `[restart] planned marker write failed: <code>` line and the restart continues (the next boot clears
  // it, and a missing marker only costs the next hook call its full window). Reached only on the
  // ACCEPTED path: every refusal above returns before this point.
  approvalHookMarkers.writePlannedMarker({ port: S.PORT, restartId: restartReceipt.restartId });

  // Every teardown step below is phase-timed: without it, a slow teardown prints nothing between
  // the restart ledger line and the WAL checkpoint, so no step can be attributed to a statement.
  // Boot has had [boot-profile] for exactly this reason; this is its counterpart.
  S._restartProfile.reset();

  // Notify all connected browsers that a restart is imminent so they can show
  // a "Restarting..." banner immediately (even for API-triggered restarts).
  S._restartProfile.measure('notify-clients', () => {
    for (const client of S.wss.clients) {
      try { wsOutbound._wsSend(client, JSON.stringify({ type: 'server-restarting' })); } catch {}
    }
    _announceOutboundRestart(); // the same notice on the control links THIS process dialed
  });

  S._isShuttingDown = true;
  S._restartProfile.measure('goal-dispatcher-close', () => S.runtimeGoalContinuationDispatcher.close());
  clearInterval(S.runtimeInteractionExpiryTimer);
  S._restartProfile.measure('memda-history-runtime-close', () => S._memdaHistoryMigrationRuntime?.close());
  const idleAnalysisShutdown = S._restartProfile.measure('idle-analysis:start', () => S.quiesceRecentlyIdleAnalysisScheduler(S._recentlyIdleAnalysisScheduler, {
    timeoutMs: Math.max(100, Number(S.serverConfig.CTM_SESSION_ANALYSIS_SHUTDOWN_MS) || 5000),
  }));
  S._restartProfile.measure('sd-notify-stopping', () => S.sdNotify.stopping('CTM restarting'));
  // beside the browser-socket close, the same 1012/'CTM restart' on the control links this
  // process dialed; both are awaited at the existing `ws-close:await` below.
  const wsShutdown = S._restartProfile.measure('ws-close:start', () => Promise.all([
    apiDiagnostics2._closeWebSocketClientsForRestart('restart', { preCloseDelayMs: 50 }),
    _closeOutboundLinksForRestart(),
  ]).then(([ws]) => ws));
  const httpShutdown = S._restartProfile.measure('http-close:start', () => apiDiagnostics2._stopAcceptingHttpRequests('restart'));
  let schedulerShutdown = null;
  S._restartProfile.measure('scheduler-shutdown:start', () => {
    try { if (S._ctmScheduler) schedulerShutdown = S._ctmScheduler.shutdown().catch(() => {}); } catch {}
  });
  S._restartProfile.measure('session-capture-detach', () => {
    try { if (S._sessionCapture) S._sessionCapture.detach(); } catch {}
  });
  S._restartProfile.measure('session-stream-stop', () => {
    try { if (S._sessionStream) S._sessionStream.stop(); } catch {}
  });
  S._restartProfile.measure('jsonl-watcher-stop', () => {
    // The process exits next: leave fs.watch handles for the OS to reclaim. Closing them here only
    // moves the same cost — each close() rebuilds libuv's per-loop FSEventStream with every
    // remaining path (fsevents.c uv__fs_event_close -> uv_sem_wait), which can block the main
    // loop. Two things make leaving them correct now: every
    // directory watcher lives in the forked watch child (lib/watch-worker-client.js), and every
    // exit door SIGKILLs that child, so the kernel reclaims its handles with no
    // per-handle close at all.
    try { if (S._jsonlWatcher) S._jsonlWatcher.stop({ closeHandles: false }); } catch {}
  });

  setTimeout(() => S._withTeardownDeadline(async () => { // one overall deadline; expiry ledgers the stuck step then exit-42
    await S._restartProfile.measureAsync('scheduler-shutdown:await', async () => {
      try { if (schedulerShutdown) await schedulerShutdown; } catch {}
    });
    await S._restartProfile.measureAsync('ws-close:await', async () => {
      try { await wsShutdown; } catch {}
    });
    await S._restartProfile.measureAsync('http-close:await', async () => {
      try { await httpShutdown; } catch {}
    });
    const idleAnalysisResult = await S._restartProfile.measureAsync('idle-analysis:await', () => idleAnalysisShutdown);
    if (idleAnalysisResult.timedOut) console.warn('[restart] idle session analysis did not quiesce before deadline');
    // follow-up: same boundary as shutdown() -- stop this independent writer before the
    // teardown below, phase-timed through the existing restart profile.
    await S._restartProfile.measureAsync('usage-ledger-stop', async () => {
      try { await S.usageLedgerRuntime.currentUsageLedger()?.stop(); } catch (error) { S.errorSink.report('restart:usage-ledger-stop', error); }
    });
    await S._restartProfile.measureAsync('quiesce-sessions', () => refreshSession._quiesceSessionsForProcessExit('restart'));
    await S._restartProfile.measureAsync('headless-worker-terminate', async () => {
      try { await S.headlessWorker.terminate({ intent: 'restart' }); } catch {}
    });
    S._ctmDbClosingForProcessExit = true;
    await S._restartProfile.measureAsync('flush-session-diagnostics', () => wsOutbound._flushSessionDiagnosticsForExit({ phase: 'restart' }));
    await S._restartProfile.measureAsync('close-media-store', () => checkpointWal._closeMediaStore());
    const dbExit = await checkpointWal._closeDbForProcessExit('restart');
    const restartCheckpoint = dbExit.checkpoint;
    await S._restartProfile.measureAsync('managed-browser-close', async () => {
      try { await S.managedBrowserBroker.close(); } catch (e) { console.error('[restart] managed browser close failed:', e.message); }
    });
    await S._restartProfile.measureAsync('runtime-goal-store-close', async () => {
      try { await S.runtimeGoalStore.close?.(); } catch (e) { console.error('[restart] runtime goal store close failed:', e.message); }
    });
    S._restartLedger.recordRestartQuiesced(
      restartReceipt, {
        oldPid: process.pid,
        build: S._bootBuildSha,
        quiesce: { checkpoint: restartCheckpoint },
      },
    );
    // The whole point of the profile: print it BEFORE the exit, so a slow restart names
    // its slowest phase in the same log the ledger line is in.
    try { console.log(S._restartProfile.summary()); } catch {}
    // Memda is NOT stopped here: the new CTM adopts the running daemon by pid at boot.
    // that hold is true on Linux too, not just
    // under launchd -- Memda moves itself into its own scope at boot, before it forks, so systemd's
    // KillMode=control-group sweep of ctm.service leaves the daemon running for boot to adopt by pid
    // (server/parts/47-refresh-session.js stops Memda only on a real SHUTDOWN, not a restart).
    // Force exit after cleanup — node-pty can keep the event loop alive.
    // Exit code 42: launchd KeepAlive restarts on non-zero exit (clean only).
    // the door's reason is the ONE thing the self-restart watchdog changes -- an unattended
    // restart names itself ('self-restart') so the respawn is attributable without reading the ledger.
    // 'api-restart' is the HTTP path's reason, exactly as before.
    const exitReason = method === 'self-watchdog' ? 'self-restart' : 'api-restart';
    await golivePreflight._exitForLaunchdRestart(exitReason, restartReceipt, { dbClose: S._dbCloseOutcome(dbExit) });
  }, { currentStep: S._restartProfile.current, onExpire: S._createTeardownExpiry({ ledger: S._restartLedger, receipt: restartReceipt, build: S._bootBuildSha, exitForRestart: golivePreflight._exitForLaunchdRestart }) }), 300);

  // The verdict the caller (and the watchdog) acts on. `guard` rides back only so the HTTP wrapper
  // below can write the byte-identical 200 body it writes today; the watchdog ignores it. The
  // teardown above is scheduled, not awaited, so this returns in the same tick.
  // an OWNER press additionally carries the `interrupts` record of what it overrode, so the HTTP
  // wrapper can name it in the 200 body. Nothing else reads it, and a non-owner return is unchanged.
  return owner
    ? {
      accepted: true,
      restartId: restartReceipt.restartId,
      guard,
      owner: true,
      interrupts: ownerInterrupts({
        sessions: guard.blockers,
        inhibitors: inhibitorAdmission.covering,
        backup: backupInfo && !backupWait.expired
          ? { label: backupInfo.label, started_at: new Date(backupInfo.startedAt).toISOString() }
          : null,
      }),
    }
    : { accepted: true, restartId: restartReceipt.restartId, guard };
}

// ------------------------------------------------------------------------------------------------
// the read-only `restart_gate`.
//
// ONE cached fact, served additively on GET /api/services/status (server/parts/49-mcp-gateway.js) and
// GET /api/instance/update-gate (above), so neither client has to POST — and be refused — to learn
// whether a restart would be accepted now. It is built from the door's OWN functions and changes
// nothing about what the door accepts or refuses: the facts come from the same
// `_backupInFlightInfo`/`_restartGuardSnapshot` this file already serves on update-gate, and the
// skew fact from the shared pair-protocol reader. lib/restart-gate.js owns the caching, the TTL and
// the shape; this section is only the wiring.
//
// The validated-boot blocker was REMOVED: a restart is never refused
// for HEAD being ahead of refs/landing/validated/main, so the gate no longer reports such a blocker.
// ------------------------------------------------------------------------------------------------

/** The gate's seam: `_backupInFlightInfo`'s raw info, named the way blocker is — produced
 * by the SAME `_backupBlocker` the 409 body above uses, so the gate's `retry_after_s` and the
 * refusal's can never drift apart. `null` when no backup is in flight (or the runner is absent).
 */
function _restartGateBackupInfo() {
  const info = _backupInFlightInfo();
  if (!info) return null;
  const blocker = _backupBlocker(info, Date.now());
  return { ...blocker.backup, retry_after_s: blocker.retry_after_s };
}

/** The gate's seam: the SAME `pair_protocol.skew` read 49-mcp-gateway.js serves — ctm 0 is an
 * unknown boot value and fails OPEN, never a skew, exactly as the Memda restart door does.
 */
function _restartGateMemdaSkew() {
  const ctm = S._bootPairProtocol || 0;
  const disk = readOnDiskPairProtocol();
  return ctm > 0 && disk.ok && disk.version > ctm;
}

/** The newest restart receipt, read ASYNC off the ledger tail (no sync fs on CTM's main thread). */
function _readNewestRestartReceipt() {
  const ledger = S._restartLedger;
  if (!ledger || typeof ledger.readNewestRestartReceipt !== 'function') return null;
  return ledger.readNewestRestartReceipt();
}

// The ONE gate instance: both read endpoints read out of it.
const restartGate = createRestartGate({
  guardSnapshot: () => _restartGuardSnapshot(),
  backupInfo: _restartGateBackupInfo,
  lastReceipt: _readNewestRestartReceipt,
  memdaSkew: _restartGateMemdaSkew,
  // the SAME registry the door's admission reads, through the SAME row shape, so the
  // gate's blocker and the 409 body can never name different holders.
  inhibitors: () => _restartGateInhibitors(),
  // this process's build, and the ONE-press receipt reader `read({ restartId })` uses.
  bootBuild: () => S._bootBuildSha,
  receiptById: (id) => S._restartLedger.readRestartReceiptById(id),
  // the pending restart-when-idle intent, served additively as `intent` for the
  // banner. `readIntent` takes the live env as a PARAMETER (never a raw process.env.CTM_* read here)
  // and never throws; a missing intent is `null`.
  intent: () => readIntent({ env: process.env }),
});

/** The ADDITIVE `restart_gate` block both endpoints serve. Never rejects (a poll must not 500).
 * `options.restartId` (from `?restart_id=` on the status poll) narrows `last_restart`
 * to THAT press's receipt, read fresh off the ledger -- so a client resolving a pending restart never
 * reads another press's verdict.
 */
function readRestartGate(options) {
  return restartGate.read(options);
}

// The HTTP door. Unchanged contract: the same 409 and 200 bodies, on the same status codes, in the
// same key order as before the response is still written BEFORE the deferred teardown runs.
//
// Observability only: the on-disk HEAD's read-only verdict is recorded on the restart's `requested`
// ledger row, but it NEVER refuses the restart — a HEAD ahead of `refs/landing/validated/main` proceeds
// exactly like any other. The verdict read is fail-open and bounded (lib/validated-boot.js), so a git hiccup can
// never block or delay a restart; a throw is reported and the restart proceeds with no verdict.
async function apiRestartCtm(req, res) {
  const reqUrl = new URL(req.url, 'http://localhost');
  if (S._restartLedger.guardApiRestart(req, res, reqUrl, { build: S._bootBuildSha })) return;
  // Built the same way ledgerRestartAttempt built it inline before (X-CTM-Restart-Requester
  // header, else the UI's clientId/sessionId, else { source: 'unknown' }), plus the attribution
  // the UI now sends (`?action=<closed set>&chain=<id>`) -- read through the ledger seam's own
  // query reader so the CTM row and the memda row agree. A DI stub that predates that reader keeps
  // today's clientId/sessionId shape (feature-detected, never assumed).
  const requester = typeof S._restartLedger.requesterForRestartQuery === 'function'
    ? S._restartLedger.requesterForRestartQuery(req, reqUrl.searchParams)
    : S._restartLedger.requesterFromRequest(req, {
      clientId: reqUrl.searchParams.get('clientId'),
      sessionId: reqUrl.searchParams.get('sessionId'),
    });
  // the owner proof, from facts the SERVER owns -- the shared owner-auth decision
  // or a live OPEN socket whose server-issued clientId this request names and whose door class is the
  // owner's. It is computed HERE (the wrapper), never in the body/query/header: `o.owner` below is the
  // ONLY thing that can license an unrefusable restart, and the predicate fails closed (never throws).
  const principal = ownerRestartPrincipal(req, { wss: S.wss });
  let headSha;
  let validatedBootVerdict;
  try {
    // `S._validatedBootRunGit` is the test seam (a fake git); absent, the brokered async launcher is
    // used. `validatedBootVerdict` already fails open on every git error (it never throws for a repo
    // it cannot read), so this `catch` only guards a seam that throws synchronously.
    const verdict = await validatedBoot.validatedBootVerdict({
      repoRoot: validatedBoot.resolveInstanceRepoRoot(S.__dirname),
      runGit: S._validatedBootRunGit,
    });
    headSha = verdict.head;
    validatedBootVerdict = { verdict: verdict.verdict, validated: verdict.validated };
  } catch (error) {
    /* REPORT via the sink: a verdict we could not read must never block or delay the restart. */
    try { S.errorSink.report('restart:validated-boot-verdict', error); } catch { /* expected: reporting must never throw */ }
  }
  let out;
  try {
    out = restartCtmInProcess({
      // `?reason=` is honoured exactly as before; absent, the restart names itself with
      // `reason: 'api-restart'` (today's row left it empty).
      reason: reqUrl.searchParams.get('reason') || 'api-restart',
      method: 'api',
      requester,
      // passed ONLY when the predicate proved the owner -- `undefined` otherwise, so a
      // non-owner attempt is byte-for-byte HEAD.
      owner: principal.owner ? { via: principal.via } : undefined,
      force: reqUrl.searchParams.get('force') === 'true',
      // the ONE waiver of the in-flight-backup block. Read exactly like `force` above -- only the
      // literal `true` waives, so a garbage or missing value is "no waiver".
      abandonBackup: reqUrl.searchParams.get('abandon_backup') === 'true',
      // (wrapper): `?override_inhibitors=inh_a,inh_b` -- the ONE waiver of the
      // restart-inhibitor block, read like `force` above: an absent/empty value is "no waiver".
      overrideInhibitors: parseOverrideInhibitors(reqUrl.searchParams),
      // `?ack_warnings=relay_last_link` -- the owner's acknowledgement of the NON-BLOCKING restart
      // warning(s), read like the other query waivers: an absent/empty value acknowledges nothing, so the
      // door answers the confirm shape again rather than restarting.
      ackWarnings: String(reqUrl.searchParams.get('ack_warnings') || '').split(',').map((value) => value.trim()).filter(Boolean),
      openTurnHoldWaived: _openTurnHoldWaived(reqUrl),
      // Observability only: the verdict computed above is written on the restart's `requested` ledger
      // row and rides the clean-shutdown marker to the next boot's line (absent when the read failed).
      headSha,
      validatedBoot: validatedBootVerdict,
    });
  } catch (error) {
    // This door is `async` now (for the gate above), so a throw from restartCtmInProcess
    // is a REJECTED PROMISE rather than the synchronous throw the router used to propagate. Keep parity
    // with server/parts/11-authorize-ws.js#handleHttpRequest, which caught that sync throw, logged it
    // and answered 500 `{ error: 'internal_error' }`: do exactly that here, so the rejection can never
    // surface as an unhandled rejection on a promise nobody awaits.
    try { S.errorSink.report('restart:api-restart-ctm', error); } catch { /* expected: reporting must never throw */ }
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'internal_error' }));
    }
    return res.end();
  }
  if (!out.accepted) {
    res.writeHead(out.status, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(out.body));
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    ok: true,
    message: 'CTM server restarting...',
    restorable_sessions: out.guard.restorableCount,
    total_sessions: out.guard.totalCount, preflight: out.guard.preflight,
    restart_id: out.restartId,
    receipt_url: `/api/diagnostics/restarts?restart_id=${encodeURIComponent(out.restartId)}`,
    // additive, and ONLY on an owner press -- the honest statement that this restart was the
    // owner's and what it overrode. A non-owner 200 is byte-for-byte the body it has always been.
    ...(out.owner ? { owner: true, interrupts: out.interrupts } : {}),
    // additive honesty field. The process is about to exit below (setTimeout -> exit path) so a
    // post-restart health gate is impossible IN this response — documented limitation,
    // not a bug. bin/restart-ctm.sh polls /api/health after this call and is the
    // health-gated way to drive a restart; this note points callers at it.
    note: 'restart accepted; this response cannot confirm the outcome — poll /api/services/status or use bin/restart-ctm.sh which health-gates',
  }));
}

// the watchdog reaches the restart through
// the state object it already holds (its own part only ever gets `S`), so the one guarded restart is
// published there as well as exported. `init/14.js` keeps wiring the HTTP door (`apiRestartCtm`) into
// the miscops API module; this is the in-process entry the watchdog calls instead of an HTTP request.
S.restartCtmInProcess = restartCtmInProcess;


async function _sweepOrphanedInputEnvelopes({ olderThanMs = 5000, limit = 200 } = {}) {
  if (!S.CTM_SUBMIT_ORPHAN_SWEEP) return { scanned: 0, orphaned: 0 };
  let remaining = Math.max(1, Math.min(Number(limit) || 200, 1000));
  let scanned = 0;
  let orphaned = 0;
  for (const session of S.sessions.values()) {
    if (remaining <= 0) break;
    if (!session || session.type !== 'memda') continue;
    const rows = [
      ...S.dbModule.listRuntimeInputEnvelopes(session.id, { result: 'received', limit: remaining }),
      ...S.dbModule.listRuntimeInputEnvelopes(session.id, { result: 'accepted', limit: remaining }),
    ];
    scanned += rows.length;
    const candidates = S.selectOrphanedInputEnvelopes(rows, { olderThanMs, limit: remaining });
    for (const row of candidates) {
      const clientMessageId = String(row.inputId || row.input_id || '').replace(/^memda:/, '');
      if (!clientMessageId) continue;
      // the marker used to be `result_reason:'orphaned_by_restart'` written alongside the
      // SAME pre-sweep result (e.g. still 'received') — that column has no surviving storage
      // (payload-minimized schema), so the marker was unreadable and the sweep was a no-op
      // as far as any reader could tell. 'orphaned' is now a first-class `result` value (see
      // INPUT_RESULTS in lib/runtime-contract.js) so it round-trips through the same envelope
      // row every other result does.
      await Promise.resolve(recordRuntime._recordRuntimeInputResultForSession(session.id, session, {
        inputId: row.inputId || row.input_id,
        source: row.source || 'composer',
        action: 'memda-message',
        appendUserInputEvent: false,
      }, S.CTM_CONV_TAIL_TRUTH ? 'orphaned' : String(row.result || 'accepted'), 'orphaned_by_restart'));
      readStored._broadcastMemdaSubmissionStatus(session, null, clientMessageId, 'needs_attention', {
        reason: 'orphaned_by_restart',
        message: 'CTM restarted before this prompt was confirmed. It is safe to retry.',
        retryable: true,
        source: row.source || 'composer',
      });
      orphaned += 1;
      remaining -= 1;
      if (remaining <= 0) break;
    }
  }
  return { scanned, orphaned };
}
function _reviewProjectsYield() {
  return new Promise(resolve => setImmediate(resolve));
}

// Registry-owned broadcast: takes the changed paths + snapshot timestamp instead of
// the old scan-status shape — the client refetches its own snapshot on receipt (reviews.js
// handleReviewProjectsUpdated).
//
// a PEER socket
// (a hub's control/viewer link, ws.peerLink) gets the SLIM, session-less shape — no `changed` paths
// (all of it dropped by the hub's relay) and no
// `reason`. The hub coalesces it per machine (lib/review-registry-push.js) and fans it out to its
// own desktops and phones. Every other client (a browser tab on THIS box) keeps today's payload.
function _broadcastReviewProjectsUpdated(paths, generatedAt, reason) {
  if (!S.wss || S.wss.clients.size === 0) return;
  const changed = Array.isArray(paths) ? paths : [];
  const at = generatedAt || Date.now();
  const payload = JSON.stringify({
    type: 'review-projects-updated',
    reason: reason || '',
    generatedAt: at,
    changed,
  });
  const peerPayload = JSON.stringify({ type: 'review-projects-updated', generatedAt: at, count: changed.length });
  for (const client of S.wss.clients) {
    if (client.readyState === 1) {
      try { wsOutbound._wsSend(client, client.peerLink ? peerPayload : payload); } catch {}
    }
  }
}

async function _getReviewProjectSessionRows() {
  return scheduleRecent._offthreadRead({
    breaker: S._reviewProjectsReadPoolBreaker,
    op: 'getAllSessionsData',
    payload: {
      dbPath: S.dbModule.getDbPath(),
      telemetryReason: 'review-projects-cold',
    },
    // page the catalog read through the shared _offthreadRead breaker/timeout/onFail path.
    run: scheduleRecent._readAllSessionsPagedRun,
    timeoutMs: S._REVIEW_PROJECTS_DB_TIMEOUT_MS,
    onSuccess: (res) => ({
      rows: Array.isArray(res?.rows) ? res.rows : [],
      providerChildMappings: Array.isArray(res?.providerChildMappings) ? res.providerChildMappings : [],
      stale: false,
    }),
    onFail: () => ({ rows: [], providerChildMappings: [], stale: true }),
  });
}

async function _buildReviewProjectBaseEntries() {
  // Gather ALL sessions (from session files), not just active ones
  const allSessions = [];
  let stale = false;
  const sessionFiles = await S.getAllSessionFilesAsyncOnMain();
  for (let i = 0; i < sessionFiles.length; i += 16) {
    const batch = sessionFiles.slice(i, i + 16);
    try {
      const result = await scheduleRecent._parseSessionMetaBatchOffThread(batch, { metadataProfile: 'display' });
      if (!Array.isArray(result)) stale = true;
      else {
        const byPath = new Map(result.map((row) => [row?.filePath, row]));
        if (result.length !== batch.length || byPath.size !== batch.length) stale = true;
        for (const item of batch) {
          const row = byPath.get(item.filePath);
          if (row?.parsed && typeof row.parsed === 'object' && !row.error) allSessions.push(row.parsed);
          else stale = true;
        }
      }
    } catch {
      stale = true;
    }
    if (i + 16 < sessionFiles.length) await _reviewProjectsYield();
  }

  // Merge titles from sessions table
  const _projSessionsMap = {};
  try {
    if (S._recentSessionRowsMapCache.map) {
      Object.assign(_projSessionsMap, S._recentSessionRowsMapCache.map);
      if ((Date.now() - Number(S._recentSessionRowsMapCache.at || 0)) >= S._RECENT_SESSIONS_CACHE_TTL) {
        scheduleRecent._scheduleRecentSessionsRebuild();
      }
    } else {
      const catalog = await _getReviewProjectSessionRows();
      stale = stale || catalog.stale === true;
      Object.assign(_projSessionsMap, await recentSession.buildSessionRowLookup(catalog.rows, catalog.providerChildMappings));
    }
  } catch {
    stale = true;
  }
  for (const s of allSessions) {
    const dbRow = _projSessionsMap[s.sessionId];
    if (dbRow && dbRow.title) {
      s.aiTitle = dbRow.title;
      s.userRenamed = !!dbRow.user_renamed;
    }
    S.sessionEmpty.applyRecentSessionEmptyState(s, dbRow);
  }

  // Active session IDs for marking active status
  const activeIds = new Set(S.sessions.keys());

  // Group by cwd, dedup by path — skip CTM-internal sessions
  const projectMap = new Map(); // cwd -> { sessions: [], mostRecent }
  for (const s of allSessions) {
    if (!s.cwd || s.isEmpty) continue;
    if (recentSession.isCtmInternalSession(s.firstMessage)) continue;
    if (!projectMap.has(s.cwd)) {
      projectMap.set(s.cwd, { sessions: [] });
    }
    projectMap.get(s.cwd).sessions.push({
      id: s.sessionId,
      label: s.aiTitle || s.title || s.firstMessage?.slice(0, 60) || s.sessionId.slice(0, 8),
      modifiedAt: s.modifiedAt,
      fileModifiedAt: s.fileModifiedAt || '',
      active: activeIds.has(s.sessionId),
      projectEntry: s.projectEntry,
      gitBranch: s.gitBranch || '',
    });
  }

  // Sort sessions within each project (newest first), compute mostRecent
  for (const [, proj] of projectMap) {
    proj.sessions.sort((a, b) => new Date(b.fileModifiedAt || b.modifiedAt || 0) - new Date(a.fileModifiedAt || a.modifiedAt || 0));
  }

  // Build results, ranked by most recent session per project
  const entries = Array.from(projectMap.entries()).map(([cwd, proj]) => ({
    cwd,
    mostRecent: proj.sessions[0]?.modifiedAt || '',
    branch: proj.sessions.find(s => s.gitBranch)?.gitBranch || '',
    sessions: proj.sessions,
  }));
  entries.sort((a, b) => new Date(b.mostRecent) - new Date(a.mostRecent));

  return { entries, stale };
}
exports._openTurnAgeMs = _openTurnAgeMs;
exports._restartGuardSnapshot = _restartGuardSnapshot;
exports.apiInstanceUpdateGate = apiInstanceUpdateGate;
// test-only: clear the first-refusal timestamps the bounded restart wait keeps per run key.
exports._resetBackupWaitForTests = _resetBackupWaitForTests;
exports._backupWaitState = _backupWaitState;
exports.apiRestartCtm = apiRestartCtm;
// server/parts/49-mcp-gateway.js serves the same block on GET /api/services/status.
exports.readRestartGate = readRestartGate;
exports.restartCtmInProcess = restartCtmInProcess;
exports._sweepOrphanedInputEnvelopes = _sweepOrphanedInputEnvelopes;
exports._reviewProjectsYield = _reviewProjectsYield;
exports._broadcastReviewProjectsUpdated = _broadcastReviewProjectsUpdated;
exports._getReviewProjectSessionRows = _getReviewProjectSessionRows;
exports._buildReviewProjectBaseEntries = _buildReviewProjectBaseEntries;
