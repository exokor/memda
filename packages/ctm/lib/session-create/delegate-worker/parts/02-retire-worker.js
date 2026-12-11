'use strict';
const S = require('../state');
const readWorker = require('./01-read-worker');
const MAX_HIDE_ATTEMPTS = 5;
const HIDE_LIVE_PROCESS_RETRY_MS = 60_000;
const TERMINAL_STAMP_RETRY_CAP_MS = 5000;



// Lifecycle ("no new flags"): same three-level idiom as
// _resolveWorkerOptions above -- `.ctm.json` `worker.retainMs`, else the source
// default (AUTO_CLEAR_AFTER_MS, one hour). No per-call
// override; this is a project-config knob only.
function _resolveRetainMs(cfg) {
  const configured = cfg?.worker?.retainMs;
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : S.AUTO_CLEAR_AFTER_MS;
}

// Resolves the retainMs for a specific worker by looking up its live session's cwd (the
// same `.ctm.json` a fresh delegate would have read). Deliberately tolerant of every kind of
// missing input (no live session, no findProjectConfig dep, no cwd) -- retention must never
// throw just because a caller's deps double doesn't implement every optional hook.
function _retainMsForSession(deps, ctmSessionId) {
  try {
    const session = typeof deps.getSession === 'function' ? deps.getSession(ctmSessionId) : null;
    const cwd = session && session.cwd;
    const cfg = cwd && typeof deps.findProjectConfig === 'function' ? deps.findProjectConfig(cwd) : null;
    return _resolveRetainMs(cfg?.data);
  } catch {
    /* expected: a throwing session/config lookup only loses the per-project retainMs override; the 1h source default is a safe retention window */
    return S.AUTO_CLEAR_AFTER_MS;
  }
}

// The earliest time the lead is
// known to have READ the row's CURRENT generation, or null. Two durable read sources, both
// generation-matched so a stale stamp from a previous generation never counts:
//   - runtime.lead_seen = {generation, at_ms}      -- the PostToolUse UUID-reference ledger
//   - runtime.report_delivered_at_ms                -- the text-returning status read
// The EARLIER finite value wins (a read is a read however it arrived). Anything unreadable is null.
function leadReadAtMs(row) {
  const runtime = readWorker._readWorkerRuntime(row) || {};
  const generation = Number(row && row.generation || 1);
  const seen = runtime.lead_seen;
  const seenAt = seen && Number(seen.generation) === generation ? Number(seen.at_ms) : NaN;
  const deliveredAt = Number(runtime.report_delivered_generation) === generation ? Number(runtime.report_delivered_at_ms) : NaN;
  const values = [seenAt, deliveredAt].filter((value) => Number.isFinite(value));
  return values.length ? Math.min(...values) : null;
}

// The failed-row predicate the hide rule and the owner-open stamp share. A row is
// failed iff its terminal status says so or it carries a non-empty failure object.
// The predicate itself now lives in
// worker-observability.js#isFailedWorkerRow, because the sidebar's per-frame `_workerFailed` marker
// (stamped by stampRestoredWorkerMarkers/loadWorkerColdMarkers) must mean exactly what this hide
// rule means; this is a thin alias, so the two readers can never drift.
const { isFailedWorkerRow: isFailedRow } = require('../../worker-observability');

// The hide rule, pure. `afterMs` is the resolved wait (the per-project
// `worker.retainMs` override, else S.AUTO_CLEAR_AFTER_MS).
//   !terminal_at            -> null (nothing to schedule)
//   failed                  -> max(terminal_at + afterMs, owner-opened-at) or null until the owner opens it
//   read (lead)             -> max(terminal_at + afterMs, readAt) or null until read
// "Read 2 h after finishing" therefore hides AT the read, not 1 h later: the wait counts from
// terminal_at, and the read only holds it back when it arrives after that window.
function _computeHideAtMs(row, afterMs) {
  if (!row || !row.terminal_at) return null;
  const t = Date.parse(row.terminal_at);
  if (!Number.isFinite(t)) return null;
  const base = t + afterMs;
  if (isFailedRow(row)) {
    const runtime = readWorker._readWorkerRuntime(row) || {};
    const opened = runtime.owner_opened_at_ms;
    const generation = Number(row.generation || 1);
    const openedAt = opened && Number(opened.generation) === generation ? Number(opened.at_ms) : NaN;
    return Number.isFinite(openedAt) ? Math.max(base, openedAt) : null;
  }
  const read = leadReadAtMs(row);
  return read != null ? Math.max(base, read) : null;
}

function retireWorkerLater(ctmSessionId, { hideAtMs, now = Date.now, reason = '' } = {}) {
  if (!Number.isFinite(hideAtMs)) return;
  const deps = readWorker._requireDeps();
  const existing = S._retentionTimers.get(ctmSessionId);
  if (existing) {
    clearTimeout(existing);
    S._retentionTimers.delete(ctmSessionId);
  }
  try {
    deps.dbModule.updateWorkerSession(ctmSessionId, { hide_at: new Date(hideAtMs).toISOString() });
  } catch (err) {
    // REPORT: the in-memory timer still fires on schedule, but a lost hide_at means a
    // restart before it fires can never re-arm this retirement (boot reload re-arms only
    // from a persisted hide_at) -- surfaced once, not swallowed.
    console.warn(`[worker-retention] failed to persist hide_at for ${ctmSessionId}: ${err.message}`);
  }
  // `armAt` owns every hop — each timer is clamped to 2^31-1 and unref'd, and a
  // clamped hop re-arms for the remainder (same map entry) instead of hiding early.
  // _hideWorker handles a failed destroy itself; a rejection here has no caller left.
  S.armAt(hideAtMs, {
    now,
    fire: () => {
      _hideWorker(ctmSessionId, { now }).catch((err) => {
        console.warn(`[worker-retention] hide of ${ctmSessionId} failed unexpectedly:`, err && err.message);
      });
    },
    onArm: (timer) => { S._retentionTimers.set(ctmSessionId, timer); },
  });
  if (reason) S._retentionReasons.set(ctmSessionId, reason); else S._retentionReasons.delete(ctmSessionId);
}

// A worker session torn down by any path OTHER than
// the retirement timer itself -- a user's ✕ (killSession), a restart teardown, a forced
// _destroySession -- leaves its unref'd retirement timer armed for up to 4h; on firing it
// stamps hidden_at (and calls the injected destroySession again) on a row whose session was
// never actually retired. server.js's _destroySession calls this for every worker
// session, BEFORE removing it from the live map, guarded so the retirement path's OWN call
// (reason 'worker-retired') never cancels the very timer that is currently firing it. No DB
// write -- cancelling is purely in-memory; a leftover persisted hide_at is harmless (nothing
// is left armed to act on it, and reloadRetirementsAtBoot re-arming it after a restart for a
// session that no longer exists is itself a no-op, same as the pre-existing "worker_sessions
// row survives even after its session is gone" boot-reload behavior).
function cancelRetirement(ctmSessionId) {
  const timer = S._retentionTimers.get(ctmSessionId);
  if (timer) clearTimeout(timer);
  S._retentionTimers.delete(ctmSessionId); S._retentionReasons.delete(ctmSessionId);
  S._hideFailures.delete(ctmSessionId); S._openHideDeferrals.delete(ctmSessionId);
}

// The ONE re-arm entry every input change goes through -- the terminal
// stamp, the lead_seen write, the report-delivered write and the owner-open of a failed worker.
// It reads the row NOW, evaluates the rule, and either re-arms the single timer authority or (a
// null result: unread non-failed, or failed-but-not-yet-opened) cancels the armed timer and clears
// the persisted hide_at, so a row that stopped being schedulable cannot keep a stale deadline that
// a restart would re-arm. Returns the armed deadline in ms, or null when nothing is scheduled.
function rearmRetention(ctmSessionId, { now = Date.now, reason = 'auto-clear' } = {}) {
  const deps = readWorker._requireDeps();
  let row;
  try { row = deps.dbModule.getWorkerSession(ctmSessionId); } catch { row = null; /* expected: an unreadable row has nothing to schedule; a later event re-arms it */ }
  if (!row || row.hidden_at) { cancelRetirement(ctmSessionId); return null; }
  const hideAtMs = _computeHideAtMs(row, _retainMsForSession(deps, ctmSessionId));
  if (hideAtMs == null) {
    cancelRetirement(ctmSessionId);
    try { deps.dbModule.updateWorkerSession(ctmSessionId, { hide_at: '' }); }
    catch (err) {
      // REPORT: the in-memory cancel above already dropped the timer; a lost hide_at clear only
      // means a restart re-arms a deadline this rule no longer wants, so it is surfaced, not thrown.
      console.warn(`[worker-retention] failed to clear hide_at for ${ctmSessionId}: ${err && err.message}`);
    }
    return null;
  }
  retireWorkerLater(ctmSessionId, { hideAtMs, now, reason });
  return hideAtMs;
}

async function _hideWorker(ctmSessionId, { now = Date.now } = {}) {
  const deps = readWorker._requireDeps();
  S._retentionTimers.delete(ctmSessionId);
  const retireReason = S._retentionReasons.get(ctmSessionId) || ''; S._retentionReasons.delete(ctmSessionId);
  const session = typeof deps.getSession === 'function' ? deps.getSession(ctmSessionId) : null;
  const nowMs = typeof now === 'function' ? now() : Number(now);
  if (session && S.isWorkerProcessRunning(session)) {
    if (!session._hideLiveRefusalLogged) {
      session._hideLiveRefusalLogged = true;
      console.warn(`[worker-retention] refusing to hide ${ctmSessionId}: worker process is still alive; re-arming +60s`);
    }
    retireWorkerLater(ctmSessionId, { hideAtMs: nowMs + HIDE_LIVE_PROCESS_RETRY_MS, now, reason: retireReason });
    return;
  }
  // The owner has the worker open in a read-only review tab. The browser
  // declares that set itself (reviewIds -> ws.reviewing); this is a server-side refusal only for the
  // automatic paths -- an explicit user Clear or a lead-close hide always wins. Same +60s re-arm as
  // the live-process refusal, logged once per deferral episode (the flag clears when the hide
  // finally proceeds).
  if (retireReason !== 'user' && retireReason !== 'lead-close'
      && typeof deps.isOpenByOwner === 'function' && deps.isOpenByOwner(ctmSessionId)) {
    if (!S._openHideDeferrals.has(ctmSessionId)) {
      S._openHideDeferrals.add(ctmSessionId);
      console.warn(`[worker-retention] deferring hide of ${ctmSessionId}: open in a viewer`);
    }
    retireWorkerLater(ctmSessionId, { hideAtMs: nowMs + HIDE_LIVE_PROCESS_RETRY_MS, now, reason: retireReason });
    return;
  }
  S._openHideDeferrals.delete(ctmSessionId);
  const hiddenAtIso = new Date(nowMs).toISOString();
  try {
    if (session && !S.isColdDeferredSession(session)) S.releaseAdmissionOnExit(session, session._exitCode);
    if (typeof deps.destroySession === 'function') {
      await deps.destroySession(ctmSessionId, 'worker-retired', { deleteSession: true });
    }
    // Retire startup_tasks row before hidden_at; failure = same branch.
    if (typeof deps.retireStartupTask !== 'function' || !(await deps.retireStartupTask(ctmSessionId, 'worker-retired'))?.retired) throw new Error('startup task not retired');
    // A failed stamp (e.g. write-lock busy) follows the same retry; the retire steps above are idempotent.
    try { deps.dbModule.updateWorkerSession(ctmSessionId, { hidden_at: hiddenAtIso }); } catch (err) { throw new Error(`hidden_at stamp: ${err && err.message}`); }
  } catch (err) {
    // A failed hide never stamps hidden_at; retry in 60s through the one timer authority.
    const failures = (S._hideFailures.get(ctmSessionId) || 0) + 1;
    if (failures >= MAX_HIDE_ATTEMPTS) {
      // Bounded: stop re-arming; hidden_at stays empty so the next boot's reload re-arms it.
      S._hideFailures.delete(ctmSessionId);
      console.warn(`[worker-retention] destroySession failed ${failures} times for ${ctmSessionId}; retries stopped (next boot re-arms):`, err && err.message);
      return;
    }
    S._hideFailures.set(ctmSessionId, failures);
    console.warn(`[worker-retention] destroySession failed for ${ctmSessionId}; will retry hide in 60s:`, err && err.message);
    retireWorkerLater(ctmSessionId, { hideAtMs: nowMs + HIDE_LIVE_PROCESS_RETRY_MS, now, reason: retireReason });
    return;
  }
  S._hideFailures.delete(ctmSessionId);
  console.log(S.workerHideLogLine(ctmSessionId, deps.dbModule, retireReason, hiddenAtIso));
  if (typeof deps.broadcastSessionList === 'function') deps.broadcastSessionList(true, { reason: 'worker-hidden' });
}

// Lifecycle stamps consumed_at exactly once -- called by
// GET /api/sessions/:id/worker-status (lib/api/sessions.js) on an ?include_report=1 read of
// a report_ready worker. Idempotent (a second read is a no-op); it still re-arms the
// retirement timer via _computeHideAtMs, but that now yields the same terminal_at + retainMs
// value, so consuming a report never shortens how long the row stays listed.
function markConsumed(ctmSessionId, { now = Date.now } = {}) {
  const deps = readWorker._requireDeps();
  let row;
  try { row = deps.dbModule.getWorkerSession(ctmSessionId); } catch { row = null; /* expected: an unreadable row is treated as no worker row, so this consume is a no-op and a later read retries */ }
  if (!row || row.consumed_at) return;
  // Consumption is a PROCESS-view concept -- a report_ready
  // worker whose process has not exited yet (terminal_at unset: markWorkerTerminal has never
  // stamped this row) records nothing here. The lead's include_report=1 read of a live
  // report_ready worker is only a fast path for consumption once the process has actually
  // exited; before that it's an ordinary, non-consuming read.
  if (!row.terminal_at) return;
  const nowMs = typeof now === 'function' ? now() : Number(now);
  const nowIso = new Date(nowMs).toISOString();
  try {
    deps.dbModule.updateWorkerSession(ctmSessionId, { consumed_at: nowIso });
  } catch {
    /* expected: an unpersisted consumed_at leaves the row unconsumed, so the next include_report read retries the stamp and the retainMs fallback still hides the worker */
    return;
  }
  row = { ...row, consumed_at: nowIso };
  // Consumption does not itself change a hide input (the rule reads terminal_at + the read
  // ledgers), but every event re-arms through the ONE entry so the armed timer can never drift from
  // the persisted rule -- a null result cancels a stale timer for a row that is no longer schedulable.
  rearmRetention(ctmSessionId, { now });
}

// Lifecycle stamps acknowledged_at exactly once -- called by
// GET /api/sessions/:id/worker-status on ANY read of a terminal worker (report_ready,
// exited, or failed). Idempotent; re-arms the retirement timer the same way markConsumed
// does, which leaves hide_at unchanged (terminal_at + retainMs).
function markAcknowledged(ctmSessionId, { now = Date.now } = {}) {
  const deps = readWorker._requireDeps();
  let row;
  try { row = deps.dbModule.getWorkerSession(ctmSessionId); } catch { row = null; /* expected: an unreadable row is treated as no worker row, so this acknowledge is a no-op and a later read retries */ }
  if (!row || row.acknowledged_at) return;
  const nowMs = typeof now === 'function' ? now() : Number(now);
  const nowIso = new Date(nowMs).toISOString();
  try {
    deps.dbModule.updateWorkerSession(ctmSessionId, { acknowledged_at: nowIso });
  } catch {
    /* expected: an unpersisted acknowledged_at leaves the row unacknowledged, so the next status read retries the stamp and the retainMs fallback still hides the worker */
    return;
  }
  row = { ...row, acknowledged_at: nowIso };
  // Same one-entry re-arm as markConsumed. A failed row yields null here, so acknowledging
  // a failure no longer arms a timer -- only the owner opening it (or the lead closing) hides it.
  rearmRetention(ctmSessionId, { now });
}

// Lifecycle stamps terminal_at/terminal_status/
// failure_json exactly once (idempotent -- a second exit-path call, or a call racing an
// already-stamped row, is a no-op except for re-arming the timer from whatever hide_at is
// already persisted, which matters if the process restarted between the stamp and the
// timer actually being armed in this process). Always schedules (or re-schedules) the
// retirement timer off the freshly-computed retainMs fallback.
// server.js's _sessionPayload cold-reads worker_failure
// off the worker_sessions row exactly once per session (s._workerFailureLoaded), the same
// way it already caches surfacePreference -- so a payload built before this worker ever
// went terminal caches a null and never re-reads. Called from both the write site below
// (the failure_json patch actually lands) and retireWorkerOnExit (the PTY-exit hook that
// calls markWorkerTerminal), so the next broadcast after either always cold-reads.
function _invalidateWorkerFailureCache(deps, ctmSessionId) {
  const session = typeof deps.getSession === 'function' ? deps.getSession(ctmSessionId) : null;
  if (!session) return;
  session._workerFailureLoaded = false;
  session._workerFailure = null;
}

// The checkpoint
// payload a REVIEW worker's launch record carries — `{reviewId, cwd, reportPath}` — or null for every
// ordinary worker (an absent `checkpointReviewId` is the "not a checkpoint review" test). The reader
// lives in lib/lane-trial/checkpoint.js so the terminal settle HERE and the door's stuck-row recovery
// resolve the payload EXACTLY the same way (no second copy); this is a thin alias kept for the export.
function _checkpointReviewOf(row) {
  return require('../../../lane-trial/checkpoint').checkpointReviewOf(row);
}

// Settle the checkpoint review this just-terminal worker performed. The report text is the
// report file the worker wrote (falling back to its final assistant text when no file exists). Never
// throws into the terminal stamp: a failure here is REPORTED and retried by the next settle/watchdog.
async function _settleCheckpointForWorker(row, deps, { terminalStatus, fallbackText } = {}) {
  const { settleCheckpoint, checkpointReviewOf, readReportText } = require('../../../lane-trial/checkpoint');
  const payload = checkpointReviewOf(row);
  if (!payload) return null;
  const dbModule = deps.dbModule || {};
  const readDb = typeof dbModule.dbFor === 'function' ? dbModule.dbFor('programs')
    : (typeof dbModule.getDomainDb === 'function' ? dbModule.getDomainDb('core') : (dbModule.db || null));
  const laneTrialMutate = typeof dbModule.laneTrialStoreMutate === 'function'
    ? (op, args) => dbModule.laneTrialStoreMutate(op, args) : null;
  if (!readDb || !laneTrialMutate) return null;
  const reportText = await readReportText(payload, typeof fallbackText === 'string' ? fallbackText : undefined);
  return settleCheckpoint({ reviewId: payload.reviewId, workerCtmSessionId: row.ctm_session_id, terminalStatus, reportText, cwd: payload.cwd }, { db: readDb, laneTrialMutate });
}

function _finalReviewOf(row) {
  return require('../../../lane-review/final-review').finalReviewOf(row);
}

// Settle the
// ENFORCED final review this just-terminal worker performed. The same "never throws into the terminal
// stamp" rule as _settleCheckpointForWorker: a failure is REPORTED and retried by the next settle/
// watchdog, never re-thrown into the exit path. The delivery rides the program lane-message store op
// (`programMutate`), with `from:'CTM'` — the review is CTM-authored, not the EM's.
async function _settleFinalReviewForWorker(row, deps, { terminalStatus, fallbackText } = {}) {
  const { settleFinalReview, finalReviewOf } = require('../../../lane-review/final-review');
  // The report text is the review worker's report file, falling back to its final assistant text — the
  // SAME reader the checkpoint settle uses, so there is one rule for "what the worker said".
  const { readReportText } = require('../../../lane-trial/checkpoint');
  const payload = finalReviewOf(row);
  if (!payload) return null;
  const dbModule = deps.dbModule || {};
  const readDb = typeof dbModule.dbFor === 'function' ? dbModule.dbFor('programs')
    : (typeof dbModule.getDomainDb === 'function' ? dbModule.getDomainDb('core') : (dbModule.db || null));
  const laneReviewStoreMutate = typeof dbModule.laneReviewStoreMutate === 'function'
    ? (op, args) => dbModule.laneReviewStoreMutate(op, args) : null;
  const programMutate = typeof dbModule.programStoreMutate === 'function'
    ? (op, args) => dbModule.programStoreMutate(op, args) : null;
  if (!readDb || !laneReviewStoreMutate) return null;
  const programOps = require('../../../program/program-ops');
  const reportText = await readReportText(payload, typeof fallbackText === 'string' ? fallbackText : undefined);
  return settleFinalReview({ reviewId: payload.reviewId, workerCtmSessionId: row.ctm_session_id, terminalStatus, reportText }, {
    db: readDb,
    laneReviewStoreMutate,
    ...(programMutate ? { deliverToLane: (args) => programOps.deliverToLane(args, { db: readDb, mutate: programMutate }) } : {}),
    // The reviewer's launch record — the settle reads `launch_json.
    // probeDoor` through this to decide whether the door was available, which is what makes the
    // `unchecked_decisive` refusal live in production. It is the db module's OWN `getWorkerSession` (the
    // same read markWorkerTerminal already uses above), so no new require edge appears here and the
    // init/01.js "final-review -> delegate-worker -> 02-retire-worker" cycle note stays true.
    ...(typeof dbModule.getWorkerSession === 'function'
      ? { getWorkerSession: (ctmSessionId) => dbModule.getWorkerSession(ctmSessionId) } : {}),
  });
}

function markWorkerTerminal(ctmSessionId, options = {}) {
 // The options object is
  // destructured from a named binding (not inline) so the OWN presence of expectedGeneration can
  // tell "this retry chain carried the generation it began in" apart from "not provided"; a
  // present-but-invalid target is refused rather than silently treated as unfenced. Every other
  // option keeps its exact default, and the legacy `|| 1` row interpretation is unchanged.
  const { terminalStatus, failure = null, runtime = null, now = Date.now, retry = 0, firstAttemptMs = null } = options;
  const hasExpectedGeneration = Object.prototype.hasOwnProperty.call(options, 'expectedGeneration');
  const deps = readWorker._requireDeps();
  let row;
  try { row = deps.dbModule.getWorkerSession(ctmSessionId); } catch { row = null; /* expected: an unreadable row is treated as no worker row, so nothing is stamped or scheduled -- a later exit-path call or the boot reload retries */ }
  // A row that no longer exists, or that another path already hid (hidden_at stamped =
  // the worker is retired and its row is out of every listing), ends the retry chain here.
  if (!row || row.hidden_at) return;
  // The generation this stamp BEGAN in -- captured once on the first entry and
  // carried verbatim through every retry, never resampled and never taken from runtime.generation
  // (absent on a boot retirement, possibly stale telemetry). A resume legitimately reopens the
  // empty-terminal window for its successor generation (worker-continuation.js); this operation
  // must not spend that window, so a row that has moved on is left with no mutation and no
  // terminal side effect at all.
  const observedGeneration = Number(row.generation || 1);
  const targetGeneration = hasExpectedGeneration ? options.expectedGeneration : observedGeneration;
  if (!Number.isSafeInteger(targetGeneration) || targetGeneration <= 0) return;
  if (observedGeneration !== targetGeneration) return;
  const nowMs = typeof now === 'function' ? now() : Number(now);
  const nowIso = new Date(nowMs).toISOString();
  const patch = {};
  if (!row.terminal_at) {
    patch.terminal_at = nowIso;
    patch.terminal_status = String(terminalStatus || '');
    if (failure) patch.failure_json = JSON.stringify(failure);
  }
  if (runtime) {
    const previousRuntime = readWorker._readWorkerRuntime(row) || {};
    const continuations = Array.isArray(runtime.continuations) ? runtime.continuations : (Array.isArray(previousRuntime.continuations) ? previousRuntime.continuations : []);
    const generation = Number(runtime.generation || previousRuntime.generation || row.generation || 1);
    const turns = Number.isInteger(runtime.turns) ? runtime.turns : null;
    patch.runtime_json = JSON.stringify({
      ...previousRuntime,
      ...runtime,
      progress: runtime.progress || previousRuntime.progress,
      event_receipts: runtime.event_receipts || previousRuntime.event_receipts,
      continuations: continuations.map((item) => {
        if (Number(item && item.generation) !== generation || item.state === 'blocked') return item;
        const observed = turns != null && turns > 0;
        return {
          ...item,
          state: 'terminal',
          terminalAt: item.terminalAt || nowIso,
          ...(observed ? { agentConsumed: true, agentConsumedAt: item.agentConsumedAt || nowIso } : {}),
        };
      }).slice(-32),
    });
  }
  if (Object.keys(patch).length) {
    let accepted;
    try {
      // The write goes through the existing helper with the generation fence
      // bound out-of-band (never inside the patch), so a row that advanced since the read above
      // matches zero rows instead of being stamped by a stale operation.
      accepted = deps.dbModule.updateWorkerSession(ctmSessionId, patch, { expectedGeneration: targetGeneration });
    } catch (err) {
      // A busy write lock fails FAST and the old early return also dropped the wait wake + terminal sentinel -- disposition is now REPORT + retry of the whole stamp.
      // That retry has NO attempt ceiling -- a transient lock error is not the stamp's
      // failure, it is contention on the main-thread writer, and a burst of back-to-back
      // transactions can outlive any small fixed attempt budget, leaving finished workers
      // listed as live. The chain ends at the top of the
      // re-entered call: row gone / hidden_at set, or the patch finding terminal_at already
      // written -- and, of course, when this write lands.
      // The retry's terminal writes start only when it fires, so the pending retry is tracked by the terminal settle.
      if (['SQLITE_WRITE_LOCK_BUSY', 'SQLITE_BUSY', 'SQLITE_LOCKED'].includes(err && err.code)) {
        const firstAtMs = firstAttemptMs ?? nowMs;
        if (retry === 5) console.warn(`[delegate-worker] terminal stamp still busy after 6 attempts (${String((err && err.code) || 'write_failed').slice(0, 48)}); retrying every ${TERMINAL_STAMP_RETRY_CAP_MS} ms`);
        // The retry carries the SAME captured generation, so the fence is re-applied against
        // whatever the row says when it fires rather than re-derived from a newer row.
        return void S.workerLedger.trackTerminalWork(new Promise((resolve) => setTimeout(() => { try { markWorkerTerminal(ctmSessionId, { terminalStatus, failure, runtime, now, retry: retry + 1, firstAttemptMs: firstAtMs, expectedGeneration: targetGeneration }); } finally { resolve(); } }, Math.min(100 * (retry + 1), TERMINAL_STAMP_RETRY_CAP_MS)).unref?.()));
      }
      console.warn(`[delegate-worker] terminal stamp failed (${String((err && err.code) || "write_failed").slice(0, 48)})`); return;
    }
    // A refused write is not a hint -- a definite false exits here, BEFORE the
    // local row merge, the failure-cache invalidation, the terminal publication/ledger, the
    // sentinel/journal and the retention arm. Legacy producers that return undefined keep their
    // existing behavior; the production helper always returns a boolean.
    if (accepted === false) return;
    row = { ...row, ...patch };
    if (retry > 0) console.log(`[delegate-worker] terminal stamp landed for ${ctmSessionId} after ${retry + 1} attempts in ${nowMs - (firstAttemptMs ?? nowMs)} ms`);
    _invalidateWorkerFailureCache(deps, ctmSessionId);
  }
  const session = typeof deps.getSession === 'function' ? deps.getSession(ctmSessionId) : null;
  if (session) {
    session._workerTerminalAt = String(row.terminal_at || nowIso);
 // The sidebar's failed verdict is
    // an IN-MEMORY marker stamped here, from the SAME durable row this terminal stamp just wrote --
    // never a payload-side cold read. The session-list broadcast is a lightweight payload
    // (server/parts/44-session-payload.js `allowColdRead = !lightweight && !stormSafe`), so the
    // cold-only `worker_failure` object is null on every sidebar frame; without this marker a worker
    // the server settled `terminal_status === 'failed'` reached the client as a plain finished worker
    // and folded behind the lead's "N done" sub-toggle.
    session._workerFailed = isFailedRow(row);
  }
  const observer = session && session._workerTurnCounter;
  const workerRuntime = readWorker._readWorkerRuntime(row) || runtime || {};
  const progressRecord = S.progressForGeneration(workerRuntime.progress, Number(row.generation || 1)), snapshot = progressRecord?.current || null;
  S.workerObservability.publishWorkerEvent(ctmSessionId, 'terminal', {
    at_ms: nowMs,
    status: String(terminalStatus || ''),
    exit_code: Number.isInteger(workerRuntime.exitCode) ? workerRuntime.exitCode : null, request_duration_p50_ms: workerRuntime.requestBudget?.requestDurationP50Ms ?? null,
    failure_class: typeof failure?.class === 'string' ? failure.class : '', next_step: typeof failure?.next_step === 'string' ? failure.next_step : '',
    ...S.workerLedger.recordTerminal({ ctmSessionId, row, recipe: readWorker._readWorkerLaunchRecipe(row), runtime: workerRuntime, observer, snapshot, progressRecord, terminalStatus, failure, nowMs, dataDir: deps.getDataDir(), first: 'terminal_at' in patch }),
    scope: snapshot?.scope || 'workspace',
    files_changed: snapshot?.filesChanged ?? null,
    lines_added: snapshot?.linesAdded ?? null,
    lines_removed: snapshot?.linesRemoved ?? null,
    untracked_files: snapshot?.untrackedFiles ?? null,
    fingerprint: snapshot?.fingerprint || null,
    error: snapshot?.error || null,
    partial: snapshot?.partial ?? null,
    ...S.workerBudgetSetup.receiptEvidence(workerRuntime.requestBudget),
    baseline_changed: progressRecord ? S.baselineChanged(progressRecord) : null,
    turns: Number.isInteger(workerRuntime.turns) ? workerRuntime.turns : (observer ? Number(observer.count || 0) : null),
    context_tokens: S.workerContextCounters(observer, workerRuntime.requestBudget, workerRuntime).contextTokens, context_tokens_total: S.workerContextCounters(observer, workerRuntime.requestBudget, workerRuntime).contextTokensTotal,
    peak_context_tokens: S.workerContextCounters(observer, workerRuntime.requestBudget, workerRuntime).peakContextTokens, compactions_observed: S.workerContextCounters(observer, workerRuntime.requestBudget, workerRuntime).compactionsObserved,
    tool_counts: observer ? observer.toolCounts : (workerRuntime.toolCounts ?? null),
    read_tool_calls: observer ? observer.readToolCalls : (Number.isInteger(workerRuntime.readToolCalls) ? workerRuntime.readToolCalls : null),
    bash_calls: observer ? observer.bashCalls : (Number.isInteger(workerRuntime.bashCalls) ? workerRuntime.bashCalls : null),
  });
  // The terminal stamp is the primary input change, so it always goes through the one re-arm
  // entry (a null result -- an unread, non-failed row -- cancels any stale timer and clears hide_at).
  rearmRetention(ctmSessionId, { now: () => nowMs });
  // A just-terminal REVIEW worker settles its checkpoint review (idempotent — a row already
  // done/invalid is never rewritten), which is what writes the receipt the commit hook reads. The
  // report text is the worker's report file; the terminal wake the parent already relies on is unchanged.
  if (row.terminal_at) {
    const settleOpts = { terminalStatus: String(row.terminal_status || terminalStatus || ''), fallbackText: runtime && typeof runtime.finalText === 'string' ? runtime.finalText : undefined };
    _settleCheckpointForWorker(row, deps, settleOpts)
      .catch((error) => {
        // REPORT: the terminal stamp has already landed; a failed settle is retried by the next terminal
        // call or the watchdog sweep, and must never be re-thrown into the exit path.
        console.warn(`[delegate-worker] checkpoint settle failed for ${ctmSessionId}: ${error && error.message}`);
      });
 // The same rule for
    // a just-terminal FINAL-REVIEW worker — settle the review (verdict parse, findings, receipt, delivery),
    // idempotent and never thrown into the exit path. A worker that is not a final reviewer has no
    // `finalReviewId` in its launch record, so this is a cheap no-op for every ordinary worker.
    _settleFinalReviewForWorker(row, deps, settleOpts)
      .catch((error) => {
        // REPORT: as above — the next terminal call or the watchdog sweep retries.
        console.warn(`[delegate-worker] final-review settle failed for ${ctmSessionId}: ${error && error.message}`);
      });
  }
}

// Callers don't await: a PROXIED worker is first stamped with the proxy's journaled stop record (one async read),
// so that deferred stamp is tracked by the terminal settle (its sentinel/journal writes start only after the read).
// The helper's captured
// numeric generation is forwarded verbatim into the deferred retirement, so the callback retires the
// generation the exit began in rather than whatever the row says once the awaited read resolves. The
// proxyless/unreadable-row path calls run() with no argument and keeps its synchronous legacy behavior.
function retireWorkerOnExit(session, { now = Date.now } = {}) {
  if (!session || session.agentRole !== 'worker' || !session.id) return undefined;
  const result = S.workerBudgetSetup.retireAfterStopRecord(() => readWorker._requireDeps().dbModule, session.id, readWorker._readWorkerLaunchRecipe, (expectedGeneration) => retireNow(session, now, expectedGeneration));
  return result && typeof result.then === 'function' ? S.workerLedger.trackTerminalWork(result) : result;
}

// `expectedGeneration` is an INTERNAL continuation argument -- the numeric
// generation captured before the deferred stop-record read. undefined means the legacy proxyless /
// unreadable-row path, which keeps its exact behavior.
function retireNow(session, now, expectedGeneration) {
  let result;
  try {
    result = readWorker.getWorkerStatus(session.id, { now });
  } catch {
    /* expected: a status derivation that throws at exit (deps not configured, db closing during shutdown) cannot name a terminal status, so the row is left un-stamped and retention degrades to "never auto-hidden" rather than stamping a guess */
    return;
  }
  // A provided target differing from current-row status exits before terminal side effects.
  // Omission retains the legacy proxyless/unreadable-row path.
  if (expectedGeneration !== undefined && result.generation !== expectedGeneration) return;
  if (!S._TERMINAL_STATUSES.has(result.status)) return;
  // Invalidate unconditionally here too -- markWorkerTerminal only invalidates on the
  // branch that actually writes failure_json (row.terminal_at was empty); a racing/duplicate
  // exit-path call for an already-terminal row would otherwise skip invalidation entirely.
  const deps = readWorker._requireDeps();
  _invalidateWorkerFailureCache(deps, session.id);
  const observer = session._workerTurnCounter || null;
  const runtime = {
    generation: result.generation,
    turns: observer ? Number(observer.count || 0) : (Number.isInteger(session._workerTurnCount) ? session._workerTurnCount : null),
    exitCode: session._exitCode == null ? null : Number(session._exitCode), /* exit-code report, not liveness */ exitSignal: session._exitSignal ?? null,
    lastActivityAt: observer ? Number(observer.lastActivityAt || 0) : null,
    contextTokens: S.workerContextCounters(observer, result.request_budget, { contextTokens: result.context_tokens, peakContextTokens: result.peak_context_tokens }).contextTokens, contextTokensTotal: S.workerContextCounters(observer, result.request_budget, { contextTokens: result.context_tokens, peakContextTokens: result.peak_context_tokens }).contextTokensTotal,
    peakContextTokens: S.workerContextCounters(observer, result.request_budget, { contextTokens: result.context_tokens, peakContextTokens: result.peak_context_tokens }).peakContextTokens, compactionsObserved: S.workerContextCounters(observer, result.request_budget, { contextTokens: result.context_tokens, peakContextTokens: result.peak_context_tokens }).compactionsObserved,
    compactions: observer ? observer.compactions : [],
    // Tool counts ride beside turns/contextTokens in the persisted snapshot: a status read
    // after the session object is gone (a Codex worker past `exited`, any worker after a CTM
    // restart) must still answer with the counts the live observer held.
    toolCounts: observer ? observer.toolCounts : null,
    readToolCalls: observer && Number.isInteger(observer.readToolCalls) ? observer.readToolCalls : null,
    bashCalls: observer && Number.isInteger(observer.bashCalls) ? observer.bashCalls : null,
    writerActions: observer && Number.isInteger(observer.writerActions) ? observer.writerActions : null,
    finalText: observer ? observer.finalText : readWorker._dshFinalTextFor(session), cliReportedCostUsd: observer ? observer.cliReportedCostUsd : null,
    providerThreadId: observer ? observer.providerThreadId : '',
  };
  // The target is spread in ONLY when this call actually carries one: the fence rejects a present-but-invalid
  // guard (a present `undefined` key is invalid), so the legacy path must omit the key, not pass undefined.
  markWorkerTerminal(session.id, {
    terminalStatus: result.status, failure: result.failure, runtime, now,
    ...(expectedGeneration === undefined ? {} : { expectedGeneration }),
  });
}

// one idempotent read repair for a
// worker that EXITED but whose row never got its exit-time stamp (the write-lock loss now
// retries). Every lead-facing reader calls this FIRST, so a dead-but-unstamped worker is never
// listed live and the stop verb never answers 'stopping' on a process that no longer exists.
// Returns 'retired' | 'lost' | null. Idempotent: a stamped or hidden row is a no-op.
// retireWorkerOnExit is deliberately NOT awaited -- a proxied worker's stamp is deferred by one
// async read and tracked by workerLedger.trackTerminalWork, so callers must not assume the
// stamp is synchronous (the next read retries anyway).
function repairExitedWorkerRow(ctmSessionId, { now = Date.now } = {}) {
  const deps = readWorker._requireDeps();
  let row = null;
  try { row = deps.dbModule.getWorkerSession(ctmSessionId); } catch { row = null; /* expected: an unreadable row cannot be repaired now; the next read retries */ }
  if (!row || row.terminal_at || row.hidden_at) return null;
  const session = typeof deps.getSession === 'function' ? deps.getSession(ctmSessionId) : null;
  if (session && session.agentRole === 'worker' && S.workerProcessExited(session)) { retireWorkerOnExit(session, { now }); return 'retired'; }
  // While boot
  // restore runs, a worker whose process SURVIVED in its session host is not in the map until it is
  // adopted, so "no session" is not "lost" yet. The restore-complete census
  // (_reloadWorkerSessionMarkersAtBoot) owns that verdict; a read before it repairs nothing.
  if (!session) {
    if (typeof deps.bootRestoreSettled === 'function' && deps.bootRestoreSettled() !== true) return null;
    S.retireLostWorker(row, { now }); return 'lost';
  }
  return null; // a live process: nothing to repair
}

// Lifecycle boot re-arm -- every live (hidden_at === '')
// worker_sessions row that already has a persisted hide_at gets its retirement timer
// re-armed at that EXACT value (never recomputed off the current retainMs, so a config
// change between boots can't silently move an already-scheduled hide). Called from the SAME
// restore-complete hook _reloadWorkerSessionMarkersAtBoot uses (server.js), after that
// function's own marker reload has run.
function reloadRetirementsAtBoot({ now = Date.now } = {}) {
  const deps = readWorker._requireDeps();
  let rows = [];
  try {
    rows = deps.dbModule.listLiveWorkerSessions() || [];
  } catch (err) {
    console.warn('[delegate-worker] could not list live worker rows to re-arm retirements at boot:', err && err.message);
    return 0;
  }
  let rearmed = 0;
  for (const row of rows) {
    if (!row.hide_at) continue;
    const hideAtMs = Date.parse(row.hide_at);
    if (!Number.isFinite(hideAtMs)) continue;
    retireWorkerLater(row.ctm_session_id, { hideAtMs, now });
    rearmed += 1;
  }
  return rearmed;
}

// Test-only: terminal worker rows, including those without hide_at.
function listPendingRetirements() {
  const deps = readWorker._requireDeps();
  try {
    return (deps.dbModule.listLiveWorkerSessions() || []).filter((r) => r && r.terminal_at);
  } catch (err) {
    console.warn('[delegate-worker] could not list pending worker retirements:', err && err.message);
    return [];
  }
}

// Test-only: clears every armed retirement timer so one test file's fake-timer runs never
// leak a real (if unref'd) timeout into a later, unrelated test (H-rules).
function _resetRetentionTimersForTest() {
  for (const t of S._retentionTimers.values()) clearTimeout(t);
  S._retentionTimers.clear();
  S._retentionReasons.clear();
  S._hideFailures.clear();
  S._openHideDeferrals.clear();
}
exports._resolveRetainMs = _resolveRetainMs;
exports._retainMsForSession = _retainMsForSession;
exports._computeHideAtMs = _computeHideAtMs;
exports.leadReadAtMs = leadReadAtMs;
exports.isFailedRow = isFailedRow;
exports.retireWorkerLater = retireWorkerLater;
exports.rearmRetention = rearmRetention;
exports.cancelRetirement = cancelRetirement;
exports._hideWorker = _hideWorker;
exports.markConsumed = markConsumed;
exports.markAcknowledged = markAcknowledged;
exports._invalidateWorkerFailureCache = _invalidateWorkerFailureCache;
exports.markWorkerTerminal = markWorkerTerminal;
exports._checkpointReviewOf = _checkpointReviewOf;
exports._settleCheckpointForWorker = _settleCheckpointForWorker;
exports._finalReviewOf = _finalReviewOf;
exports._settleFinalReviewForWorker = _settleFinalReviewForWorker;
exports.retireWorkerOnExit = retireWorkerOnExit;
exports.retireNow = retireNow;
exports.repairExitedWorkerRow = repairExitedWorkerRow;
exports.reloadRetirementsAtBoot = reloadRetirementsAtBoot;
exports.listPendingRetirements = listPendingRetirements;
exports._resetRetentionTimersForTest = _resetRetentionTimersForTest;
