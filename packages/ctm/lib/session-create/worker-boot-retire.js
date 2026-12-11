'use strict';

// The boot-path worker retirement, extracted from delegate-worker.js so that file stays under its frozen 1500-line ceiling. A factory takes the exact surfaces it needs
// (getWorkerStatus / markWorkerTerminal / classifyFailure / killSessionProcess /
// readWorkerRuntime / failureForGeneration / getWorkerSession -- plus probeLive /
// attachProgressGuard / readLaunchRecipe) to avoid a circular require --
// delegate-worker.js calls createBootRetire(...) once and re-exports retireLostWorker /
// retireSurvivingWorker / releaseWorkerCredential under the same names, so server.js and every
// test keep calling delegateWorker.retireLostWorker unchanged.

const CTM_RESTARTED_MESSAGE = "CTM restarted and the model proxy no longer holds the worker's token — resume the worker";

const { sweepWorkerTmpRoots } = require('../worker-tmp-root');
// The boot-survivor test is the shared
// process-exit predicate, never a hand-written `_exitCode != null || _exited` test.
const { workerProcessExited } = require('./worker-observability');

// After the boot retire pass has run, sweep the
// worker TMPDIR parent (lib/worker-tmp-root.js): every root whose worker is NOT live is removed
// with the primitive's own containment check; a live worker's root is never touched.
//
// `rows` is the boot worker list read AFTER the pass -- the same `listLiveWorkerSessions()` rows the
// boot reload walks (server/parts/57-pid-command.js `_reloadWorkerSessionMarkersAtBoot`). The pass
// has already stamped the rows it retired terminal, so "live" is exactly "this row is not stamped
// terminal"; a directory whose session has no row at all (a SIGKILLed CTM's leftover) is swept,
// which is the point. It MUST be the whole worker list: a narrower one would sweep a live
// worker's root out from under it.
//
// The sweep itself never throws by contract (an unreadable or absent parent is a no-op, a throwing
// predicate keeps the root), so it is called bare here -- never wrapped in a try that could hide a
// real bug. A MISSING `rows` argument is refused loudly instead of defaulting to "no worker is
// live" (which would delete every root in the parent): the same fail-closed argument guard the
// primitive applies to `isLiveWorker`. `{ rows: [] }` stays legal and still means "sweep every
// root", because that is exactly what is wanted after a SIGKILLed CTM.
//
// It needs no injected surface, so it is on the factory (the file's existing test seam) and on the
// module's exports: delegate-worker.js is at the 1500-line cap, so a boot caller reaches it by
// requiring this module directly.
function sweepWorkerTmpRootsAfterBoot({ rows, parent, fsImpl } = {}) {
  if (!Array.isArray(rows)) {
    throw new TypeError('sweepWorkerTmpRootsAfterBoot requires the post-pass worker rows (pass [] for "no worker rows")');
  }
  const liveIds = rows
    .filter((row) => row && typeof row.ctm_session_id === 'string' && row.ctm_session_id && !row.terminal_at)
    .map((row) => row.ctm_session_id.replace(/-/g, '').toLowerCase());
  const result = sweepWorkerTmpRoots({
    parent, fsImpl,
    isLiveWorker: (id12) => liveIds.some((id) => id.startsWith(id12)),
  });
  console.log(`[delegate-worker] worker tmp sweep: scanned=${result.scanned} removed=${result.removed} kept=${result.kept}`);
  return result;
}

// A report file or a journaled budget stop found at boot is stamped as
// exactly that outcome; `ctm_restarted` means exactly "no durable evidence of an outcome" --
// it is never stamped on a row whose report file exists or whose journal has a stop record.

function createBootRetire({ getWorkerStatus, markWorkerTerminal, classifyFailure, killSessionProcess, readWorkerRuntime, failureForGeneration, getWorkerSession, probeLive, attachProgressGuard, readLaunchRecipe }) {
  function ctmRestartedFailure() {
    return classifyFailure({ source: 'exit', code: 'ctm_restarted', message: CTM_RESTARTED_MESSAGE, exit: { code: null, signal: null, kill_reason: 'ctm_restarted' } });
  }

  // The journaled-stop check: getWorkerStatus does not expose WHICH branch decided, and the
  // smallest correct way to guarantee only a journaled stop (its first branch,
  // workerBudgetSetup.failureForGeneration) reaches the stamp -- never an ordinary derived
  // exit failure -- is to ask failureForGeneration again here, on the SAME (runtime,
  // generation) pair getWorkerStatus derived from.
  function journaledBudgetFailure(derived, ctmSessionId) {
    if (derived.status !== 'failed' || !derived.failure) return null;
    let workerRow = null;
    try { workerRow = getWorkerSession(ctmSessionId); } catch { workerRow = null; /* expected: an unreadable row has no journal to honor; ctm_restarted is the honest stamp */ }
    if (!workerRow) return null;
    return failureForGeneration(readWorkerRuntime(workerRow), Number(workerRow.generation || derived.generation || 1)) || null;
  }

  // Derive the boot stamp with the exit path's own truth function; getWorkerStatus already
  // ranks a journaled budget stop first, then a report file, and works with no live session.
  // `getWorkerStatus` now keeps a report-bearing LIVE worker non-terminal (report_present with a
  // live status), so the report verdict is read from `report_present`, not from the status word alone:
  // a report on the row is the finish truth here, and only a `failed` status (the journaled budget
  // stop, ranked first) may outrank it -- the same verdict the earlier `status === 'report_ready'`
  // produced for every worker that had written its report.
  function _bootTerminalDecision(ctmSessionId, now) {
    try {
      const derived = getWorkerStatus(ctmSessionId, { now });
      if (derived.status === 'report_ready' || (derived.report_present === true && derived.status !== 'failed')) return { terminalStatus: 'report_ready', failure: null };
      const journaled = journaledBudgetFailure(derived, ctmSessionId);
      if (journaled) return { terminalStatus: 'failed', failure: journaled };
      return { terminalStatus: 'failed', failure: ctmRestartedFailure() };
    } catch (err) {
      // REPORT: a derivation that throws (deps not configured, db closing) can still stamp the
      // honest no-evidence verdict; the row is never left unstamped.
      console.warn(`[delegate-worker] boot terminal decision failed for ${ctmSessionId} (${String((err && (err.code || err.message)) || 'error').slice(0, 96)}); stamping ctm_restarted`);
      return { terminalStatus: 'failed', failure: ctmRestartedFailure() };
    }
  }

  // A worker whose process survived a CTM restart can never finish -- its
  // model-proxy session (and token) died with the restart. The boot reload ENDS it honestly: the row is stamped
  // terminal `failed` with a transient, resumable `ctm_restarted` failure and the process is killed as an
  // intentional close so nothing relaunches it. No slot is counted and no token is restored.
  // "Live" cannot be _hideWorker's bare `_exitCode == null`: a session rebuilt at boot has
  // _exitCode null even when its worker went terminal before the restart or was only restored as
  // a stopped placeholder. At restore-complete the boot state that says "a process is attached"
  // is: no terminal_at on the row, no _exitCode/_exited, not _restoreDeferred, and a ptyProcess
  // -- and holds no proxy token minted by this process.
  // session._survivorRetired makes a second boot reload over the same session object a no-op.

  // A non-terminal row whose process did not survive restart: stamp terminal, kill nothing. With bootStartedAtMs, a row born/continued in THIS process (session not in the map yet) is never stamped.
  function retireLostWorker(row, { now = Date.now, bootStartedAtMs = 0 } = {}) {
    if (!row || row.terminal_at || !row.ctm_session_id) return false;
    const boot = bootStartedAtMs > 0, cur = boot && ((readWorkerRuntime(row) || {}).continuations || []).filter((c) => c && Number(c.generation) === Number(row.generation || 1)).pop();
    if (boot && (Date.parse(row.created_at) >= bootStartedAtMs || Date.parse(cur && cur.receivedAt) >= bootStartedAtMs)) return false;
    markWorkerTerminal(row.ctm_session_id, { ..._bootTerminalDecision(row.ctm_session_id, now), now });
    return true;
  }

  // Release whatever credential the proxy holds for this session, by binding. A
  // session created in THIS process holds the token string (`revokeWorkerToken`); a worker the
  // boot census kept holds only the generation the proxy reported live (`stopWorkerBudget` with
  // kind `worker_exited` revokes every entry for that binding). Both branches are best-effort:
  // an unreachable or already-down proxy must never block PTY teardown, so nothing here throws.
  function releaseWorkerCredential(session, supervisor) {
    try {
      if (!session || !supervisor) return;
      if (typeof session._workerToken === 'string' && session._workerToken) {
        supervisor.revokeWorkerToken(session._workerToken).catch(() => { /* expected: best-effort credential release on PTY exit -- an unreachable proxy must never block teardown */ });
        return;
      }
      if (Number.isSafeInteger(session._workerProxyHeld)) {
        supervisor.stopWorkerBudget(session.id, { generation: session._workerProxyHeld, kind: 'worker_exited', mode: 'now', requestedBy: 'ctm-exit' })
          .catch(() => { /* expected: best-effort credential release on PTY exit -- an unreachable proxy must never block teardown */ });
      }
    } catch (err) {
      // REPORT: the release is best-effort; a synchronous throw from an injected supervisor
      // (a stub, or a proxy client that fails before it returns a promise) is logged, never thrown.
      console.warn(`[delegate-worker] worker credential release failed for ${(session && session.id) || 'unknown'}:`, err && err.message);
    }
  }

  // The tokenless
  // predicate below is only the *candidate* set now. `session._workerToken` is never persisted
  // (delegate-worker.js:598-606) while the model proxy -- a separate process that usually
  // survives -- still holds the worker's token, so the predicate alone killed live workers
  // The proxy is the authority: ask it
  // (probeLive) before ending anything, keep the worker iff it reports a live token, and retire
  // exactly as before on every other answer including a probe error (fail closed).
  async function retireSurvivingWorker(session, row, { now = Date.now } = {}) {
    if (!session || session.agentRole !== 'worker' || !session._workerAlias || (row && row.terminal_at)) return 'skipped';
    // A session holding a model-proxy token minted by THIS process is not a restart survivor
    // (its proxy session is live); only an adopted worker whose token died with the restart is.
    if (typeof session._workerToken === 'string' && session._workerToken) return 'skipped';
    if (workerProcessExited(session) || session._restoreDeferred || !session.ptyProcess || session._survivorRetired) return 'skipped';
    // Set the latch BEFORE the await so a second boot reload over this same object is a no-op
    // even while the first probe is still in flight.
    session._survivorRetired = true;
    const ctmSessionId = (row && row.ctm_session_id) || session.id;
    const generation = Number(row && row.generation) || 1;
    let live = false;
    try { live = (await probeLive(ctmSessionId, generation)) === true; }
    catch { live = false; /* expected: fail closed -- a probe that throws (proxy down, mid-handoff, timeout) retires exactly as today */ }
    if (live) {
      // The proxy holds a live credential for this binding, so the worker keeps running.
      // Re-arm the lease renewals the create/resume paths would otherwise have installed; the
      // row stays non-terminal and no slot/row/generation changes (anti-goal: the lead sees an
      // uninterrupted worker).
      session._workerProxyHeld = generation;
      try { attachProgressGuard(session, { recipe: readLaunchRecipe(row), generation }); }
      catch (err) {
        // REPORT: a guard that could not be re-armed must not undo the keep decision -- the
        // worker still holds a live token; only lease renewals are missing until it exits.
        console.warn(`[delegate-worker] could not re-attach the progress guard for kept worker ${ctmSessionId}:`, err && err.message);
      }
      console.log(`[restore] kept adopted worker id=${String(ctmSessionId).slice(0, 8)} gen=${generation} (proxy token live)`);
      return 'kept';
    }
    // Stamp the row BEFORE the kill so the adopted exit hook's retireWorkerOnExit finds it
    // already terminal and never overwrites this failure with a derived exit-code one.
    retireLostWorker({ ctm_session_id: ctmSessionId }, { now });
    session._intentionalKill = true;
    try { killSessionProcess(session, 'ctm_restarted'); }
    catch (err) { console.warn(`[delegate-worker] could not end surviving worker ${ctmSessionId}:`, err && err.message); }
    return 'retired';
  }

  return { retireLostWorker, retireSurvivingWorker, releaseWorkerCredential, sweepWorkerTmpRootsAfterBoot, _bootTerminalDecision, CTM_RESTARTED_MESSAGE };
}

module.exports = { createBootRetire, CTM_RESTARTED_MESSAGE, sweepWorkerTmpRootsAfterBoot };
