'use strict';
const S = require('../state');
const pstripBrackets = require('./01-strip-brackets');
const ppivot = require('./03-pivot');
const crypto = require('crypto');
const { createLeadModelRequest } = require('../../lead-model-request');
const DEFAULT_RELAUNCH_DEADLINE_MS = 180_000;



// One `isIdle === false` must not leave a queued request queued
// FOREVER. A request accepted mid-turn can be refused by
// isIdle (the `running` guard AND the `generating` viewport heuristic), never re-checked -- `tryFire`
// returned at `if (!entry.edgePending) return;` with no timer -- and then dropped by a
// restart, so nothing ever appeared on the board. Arm a BOUNDED re-check off the injected timer
// (`armRetry`, cleared by `settle`), and past the cap settle `failed` so the request is visible.
// Counted as ATTEMPTS, not elapsed ms: the test harness's `now()` is not monotone per call.
// Module-level (taking the closure's `armRetry`/`fail`/`now` as arguments) so `createLeadModelSwitch`
// keeps its own-line budget.
const IDLE_RECHECK_INTERVAL_MS = 15_000; // ~10 minutes at 15 s
const IDLE_RECHECK_MAX = 40;

// A PRE-SIGNAL `park_race_protected` whose ONLY refusing protection is
// `draft` is not a terminal refusal. `park_race_protected` is only ever produced by
// `lib/session-park.js`'s abortBeforeSignal -- the process is never signalled and no relaunch started --
// and an unsent composer is a human-resolvable, time-bounded condition, so the request goes back to
// `queued` and waits through the SAME bounded idle recheck (IDLE_RECHECK_INTERVAL_MS/IDLE_RECHECK_MAX).
// Past the budget it fails with today's sentence, so the wait can never loop. Every OTHER refusing
// protection (not-resumable, not-parkable-class, not-live) stays terminal exactly as before.
// Module-level (taking the closure's `transition`/`armRetry`/`fail`/`now`) so `createLeadModelSwitch`
// keeps its own-line budget.
const DRAFT_PARK_WAIT_DETAIL = "Waiting for the tab's unsent text to be sent or cleared.";

function requeueDraftPark(entry, protections, { transition, armRetry, fail, now }) {
  entry.draftParkRechecks = (entry.draftParkRechecks || 0) + 1;
  if (entry.draftParkRechecks > IDLE_RECHECK_MAX) {
    fail(entry, 'relaunch_failed', S.parkRefusalDetail(protections), { park_code: 'park_race_protected', protections });
    return;
  }
  transition(entry, 'queued', { detail: DRAFT_PARK_WAIT_DETAIL });
  armRetry(entry, now() + IDLE_RECHECK_INTERVAL_MS);
}

// Classify a refused park (`relaunch`) once, for the caller that owns the entry. Three outcomes, in
// order: the pre-signal draft abort requeues through the bounded idle recheck; a transient
// busy/restore refusal requeues on the refusal's own clock; anything else is terminal. The
// draft-vs-transient-vs-terminal split lives here (module level, taking the closure's
// `transition`/`armRetry`/`fail`/`now`) so `runRelaunch` stays inside its own-line budget.
function resolveParkRefusal(entry, parked, { transition, armRetry, fail, now }) {
  const code = String(parked && parked.code || 'park_refused');
  const protections = Array.isArray(parked && parked.protections) ? parked.protections : [];
  const blocking = protections.filter((p) => S.NON_TRANSIENT_PROTECTIONS.has(p));
  // `park_race_protected` is only produced pre-signal (the process is never signalled), so a
  // draft-only abort there is a requeue with a visible detail, not a terminal `relaunch_failed`.
  if (code === 'park_race_protected' && blocking.length > 0 && blocking.every((p) => p === 'draft')) {
    requeueDraftPark(entry, protections, { transition, armRetry, fail, now });
    return;
  }
  if (S.REQUEUE_PARK_CODES.has(code) && blocking.length === 0) {
    // The session turned busy between the idle check and the park: never restart it, wait.
    // A `restore` protection ends on a clock, which the refusal hands over as `retryAt`; the
    // timer below wakes the request then, instead of waiting for a status edge.
    transition(entry, 'queued', { detail: protections.includes('restore') ? 'Waiting for CTM to finish restoring sessions after startup.' : 'Waiting until the session is idle.' });
    armRetry(entry, Number(parked && parked.retryAt));
    return;
  }
  // A `session_not_resumable` refusal is the same user-facing condition the
  // `not-resumable` protection gets today, so it reports the same sentence, not the code.
  fail(entry, 'relaunch_failed', S.NOT_RESUMABLE_PARK_CODES.has(code) ? S.PARK_REFUSAL_SENTENCES['not-resumable'] : S.parkRefusalDetail(protections), { park_code: code, protections });
}

// The public request's TERMINAL states (lib/lead-model-request.js: preparing -> queued -> relaunching
// -> awaiting_turn -> applied/failed/cancelled). `awaitSettled` reports one of these.
const SETTLED_REQUEST_STATES = new Set(['applied', 'failed', 'cancelled']);

function terminalOutcomeOf(entry) {
  return { state: String(entry.req.state), reason: entry.req.reason == null ? null : String(entry.req.reason) };
}

// Resolve an entry's `awaitSettled` subscribers with `outcome` (or
// release them as `{state:'unknown'}` when the entry is replaced/dropped). The waiters ride on the
// entry itself, so no per-service map is needed and a subscriber can never hang on a request the
// controller has let go. No timer is ever armed, so the subscription never keeps the process alive.
// Module-level (taking the entry) so `createLeadModelSwitch` keeps its own-line budget.
function resolveTerminalWaiters(entry, outcome) {
  const waiters = entry && entry.terminalWaiters;
  if (!waiters || waiters.size === 0) return;
  entry.terminalWaiters = null;
  for (const resolve of waiters) resolve(outcome);
}

/**
 * A REAL terminal subscription. Resolves `{state, reason}` when this session's current request
 * reaches `applied`/`failed`/`cancelled` (inside `transition()`), at once if it already has, and
 * `{state:'unknown'}` when the entry it waits on is replaced or dropped. Never rejects, arms no timer.
 * The service's own `settled()` awaits only the promises in flight AT CALL TIME, so an
 * accepted-but-queued request resolved it at once and the live caller read the wrong state.
 * @param {Map} entries
 * @param {string} sessionId
 * @param {string} [requestId] when given, only that exact request is observed
 * @returns {Promise<{state:string, reason:string|null}>}
 */
function awaitSettledFor(entries, sessionId, requestId = null) {
  const id = String(sessionId || '');
  const entry = entries.get(id);
  if (!entry) return Promise.resolve({ state: 'unknown' });
  if (requestId != null && String(entry.req.id || '') !== String(requestId)) return Promise.resolve({ state: 'unknown' });
  if (SETTLED_REQUEST_STATES.has(String(entry.req.state))) return Promise.resolve(terminalOutcomeOf(entry));
  return new Promise((resolve) => {
    if (!entry.terminalWaiters) entry.terminalWaiters = new Set();
    entry.terminalWaiters.add(resolve);
  });
}

function recheckIdleAbandonment(entry, { armRetry, fail, now }) {
  entry.idleRechecks = (entry.idleRechecks || 0) + 1;
  if (entry.idleRechecks > IDLE_RECHECK_MAX) {
    fail(entry, 'idle_never_observed', 'The session never went idle; the model switch was abandoned.');
    return;
  }
  armRetry(entry, now() + IDLE_RECHECK_INTERVAL_MS);
}

/**
 * @param {object} deps
 * @param {(sessionId: string) => ({ type: string, agent: string|null, resumeId: string, live: boolean }|null)} deps.getSessionInfo
 * @param {(sessionId: string) => (boolean|Promise<boolean>)} deps.isIdle   the server's existing interrupt-safe verdict
 * @param {(sessionId: string, opts: object) => Promise<{ ok: boolean, code?: string, protections?: string[], alreadyParked?: boolean }>} deps.park
 * @param {(sessionId: string, opts: { launchModelOverride?: string, launchEffortOverride?: string, source: string }) => Promise<boolean>} deps.restore
 * @param {(agent: string, modelId: string, sessionId: string) => (Promise<{ values: string[] }|null>|{ values: string[] }|null)} [deps.effortsFor]  the efforts the lead options row for that model supports
 * @param {(sessionId: string) => (string|null)} [deps.getStoredEffort]   the session_lead_effort row's effort
 * @param {(sessionId: string, agent: string, effort: string|null) => void} [deps.persistEffort]  set (string) or delete (null) the row
 * @param {(agent: string, routeId: string, modelId: string, sessionId: string) => Promise<{ ok: boolean, display?: string, contextWindow?: number|null, efforts?: { values: string[] }, reason?: string, message?: string }>} [deps.resolveLeadRoute]  the proxy readiness + catalog lookup for a routed request
 * @param {(sessionId: string) => (object|null)} [deps.getLeadRoute]   the session_lead_route row (non-null => a native switch must say launchLeadRoute: null)
 * @param {(sessionId: string, agent: string, route: object|null) => void} [deps.persistLeadRoute]  set (object) or delete (null) the row on a confirmed switch
 * @param {(effort: string) => Promise<{ state: string, reason?: string, error?: string }>} [deps.writeCodexDefaultEffort]
 * @param {(model: string) => Promise<{ state: string, reason?: string, error?: string, filePath?: string }>} [deps.writeCodexDefault]
 * @param {(msg: object) => void} [deps.broadcast]
 * @param {() => number} [deps.now]
 * @param {() => string} [deps.newId]
 * @param {(sessionId: string, kind: string, detail: object) => void} [deps.diagnostic]
 * @param {number} [deps.relaunchDeadlineMs]
 * @param {Function} [deps.setTimeoutFn]
 * @param {Function} [deps.clearTimeoutFn]
 */
function createLeadModelSwitch(deps) {
  const {
    getSessionInfo, isIdle, park, restore,
    writeCodexDefault = async () => ({ state: 'failed', reason: 'not_configured', error: 'no codex default writer' }),
    effortsFor = () => null,
    getStoredEffort = () => null,
    persistEffort = () => {},
    resolveLeadRoute = async () => ({ ok: false, reason: 'proxy_unconfigured' }),
    prepareHistory = async () => ({ ok: false, reason: 'history_preparation_unavailable' }),
    finalizeHistoryHandoff = async () => ({ ok: false, reason: 'history_finalization_unavailable' }),
    revalidateHistoryBeforePark = async () => ({ ok: false, reason: 'history_revalidation_unavailable' }),
    cleanupStagedTarget = async () => true,
    prepareTargetPlan = async () => null,
    resolveSourceHistoryMode = null, // absent -> 'present' (pre-change behaviour)
    stageTarget = async () => null,
    getLeadRoute = () => null,
    persistLeadRoute = () => {},
    commitTransition = null,
    beginTransition = null,
    advanceTransition = null,
    recoverSource = async () => ({ ok: false, reason: 'source_recovery_unavailable' }),
    writeCodexDefaultEffort = async () => ({ state: 'failed', reason: 'not_configured', error: 'no codex default effort writer' }),
    broadcast = () => {},
    now = Date.now,
    newId = () => crypto.randomUUID(),
    diagnostic = () => {},
    relaunchDeadlineMs = DEFAULT_RELAUNCH_DEADLINE_MS,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    // The two settled conditional-Apply seams. The serving runtime supplies the private
    // source capture and the async durable-intent read; a controller built without them can serve
    // no new action (the capture is null) and reads no intent (the read is a typed 503).
    captureActionContext = null,
    readModelIntent = null,
  } = deps;

  // sessionId -> { req, check, edgePending, tail }. In memory only: a CTM restart drops it (the
  // override was one-shot anyway). A settled request stays as the "last request" until replaced.
  const entries = new Map();
  const requestRevisions = new Map();
  const requestControllers = new Map();
  // sessionId -> what the relaunch passes and what `applied` persists for the effort (never public).
  const effortPlans = new Map();
  // requestId -> { routeId, model, contextWindow, display }: the routed launch/persist plan
  // (never public — the public request carries route_id/route_display only).
  const routePlans = new Map();
  const request = createLeadModelRequest({
    S, pstripBrackets, getSessionInfo, diagnostic, entries, publicRequest, isPending, refuse,
    captureActionContext, readModelIntent, requestReuseIsCurrent, beginTransition,
    requestControllers, requestRevisions, newId, settle, getLeadRoute, now, emit,
    resolveSourceHistoryMode, prepareTargetPlan, fail, resolveLeadRoute, effortsFor,
    getStoredEffort, advanceTransition, advanceJournal, prepareHistory, transition,
    stageTarget, cleanupStaged, effortPlans, routePlans, tryFire,
  });

  // A same-key retry may only succeed while its PHASE-APPROPRIATE exact lifetime is still current:
  // the original private SOURCE capture before the handoff, or the proved started/recovered TARGET
  // capture after it. A settled or replaced request may refuse, and it never launches again.
  function requestReuseIsCurrent(entry) {
    if (!entry) return false;
    const state = entry.req.state;
    if (state === 'preparing' || state === 'queued' || state === 'relaunching') {
      return typeof entry.capture?.isCurrent === 'function' && entry.capture.isCurrent() === true;
    }
    if (state === 'awaiting_turn') {
      return typeof entry.targetCapture?.isCurrent === 'function' && entry.targetCapture.isCurrent() === true;
    }
    return false;
  }

  function publicRequest(req) {
    return S.publicSessionModelRequest(req);
  }

  function emit(entry, kind) {
    const request = publicRequest(entry.req);
    try { diagnostic(entry.req.ctm_session_id, 'lead-model-request', { kind, id: request.id, state: request.state, reason: request.reason, model_id: request.model_id, effort: request.effort, agent: request.agent, scope: request.scope, detail: request.detail }); }
    catch (error) { process.stderr.write(`[lead-transition] diagnostic sink failed code=${String(error?.code || 'sink_failed').slice(0, 64)}\n`); }
    try { broadcast({ type: 'lead-model-request', request }); }
    catch (error) { process.stderr.write(`[lead-transition] status broadcast failed code=${String(error?.code || 'broadcast_failed').slice(0, 64)}\n`); }
  }

  function transition(entry, state, patch = {}) {
    const phase = patch.phase || ({ queued: 'verified', relaunching: 'handing_off', awaiting_turn: 'awaiting_turn', applied: 'committed', failed: 'failed', cancelled: 'cancelled' }[state]);
    const cancellable = patch.cancellable !== undefined ? patch.cancellable : !['applied', 'failed', 'cancelled'].includes(state);
    Object.assign(entry.req, patch, { state, ...(phase ? { phase } : {}), cancellable });
    emit(entry, state);
    if (SETTLED_REQUEST_STATES.has(String(state))) resolveTerminalWaiters(entry, terminalOutcomeOf(entry));
  }

  function sameTransitionOwner(entry, row) {
    const transition = entry?.transition;
    return !!transition && !!row
      && String(row.transition_id || row.transitionId || '') === String(transition.transitionId || '')
      && String(row.ctm_session_id || row.ctmSessionId || '') === String(entry.req.ctm_session_id || '')
      && Number(row.source_generation ?? row.sourceGeneration) === Number(transition.sourceGeneration)
      && Number(row.target_generation ?? row.targetGeneration) === Number(transition.targetGeneration);
  }

  function stableJournalJson(value) {
    if (Array.isArray(value)) return `[${value.map(stableJournalJson).join(',')}]`;
    if (value && typeof value === 'object') {
      return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJournalJson(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
  }

  function journalOperationApplied(row, operation) {
    if (row?.state !== operation.state) return false;
    const extra = operation.extra || {};
    if ((extra.reason ?? null) !== (row.reason ?? null)) return false;
    if ((extra.checkpoint ?? null) !== (row.checkpoint ?? null)) return false;
    for (const key of ['sourceRecipe', 'targetRecipe']) {
      if (extra[key] !== undefined && stableJournalJson(extra[key])
          !== stableJournalJson(row[key === 'sourceRecipe' ? 'source_recipe' : 'target_recipe'])) return false;
    }
    return true;
  }

  function adoptJournalRow(entry, row) {
    if (Number.isSafeInteger(Number(row?.revision))) entry.transition.revision = Number(row.revision);
    if (typeof row?.state === 'string') entry.transition.state = row.state;
    if (row?.source_recipe && typeof row.source_recipe === 'object') entry.transition.sourceRecipe = row.source_recipe;
    if (row?.target_recipe && typeof row.target_recipe === 'object') entry.transition.targetRecipe = row.target_recipe;
  }

  async function applyJournalOperation(entry, operation) {
    const transition = entry.transition;
    const initialRevision = Number(transition.revision);
    const writeAt = (expectedRevision) => advanceTransition({
      transitionId: transition.transitionId,
      expectedRevision,
      expectedGeneration: transition.sourceGeneration,
      state: operation.state,
      ...operation.extra,
    });
    const acceptChanged = (result, expectedRevision) => {
      if (!result || result.changed !== true) return null;
      const row = result.transition;
      transition.revision = Number.isSafeInteger(Number(row?.revision))
        ? Number(row.revision) : expectedRevision + 1;
      transition.state = operation.state;
      if (operation.extra.sourceRecipe) transition.sourceRecipe = operation.extra.sourceRecipe;
      if (operation.extra.targetRecipe) transition.targetRecipe = operation.extra.targetRecipe;
      return result;
    };
    const currentFrom = (result) => {
      const row = result?.transition;
      if (!sameTransitionOwner(entry, row)) return null;
      adoptJournalRow(entry, row);
      return row;
    };
    let first;
    try { first = await writeAt(initialRevision); }
    catch (firstError) {
      // A worker reply can fail after the owner committed. Retry the identical CAS once: a
      // pre-commit failure will apply it, while a post-commit failure returns the current row.
      try { first = await writeAt(initialRevision); }
      catch (retryError) {
        firstError.recoveryCode = String(retryError?.code || 'owner_retry_failed').slice(0, 64);
        throw firstError;
      }
    }
    const changed = acceptChanged(first, initialRevision);
    if (changed) return changed;
    let current = currentFrom(first);
    if (!current) throw new Error('transition journal owner changed while resolving a write result');
    if (journalOperationApplied(current, operation)) return { changed: true, transition: current, reconciled: true };

    // A different revision for the same exact transition owner is authoritative. Retry the
    // requested edge against that revision; the store's phase graph still decides if it is legal.
    const retryRevision = Number(current.revision);
    let retry = await writeAt(retryRevision);
    const retryChanged = acceptChanged(retry, retryRevision);
    if (retryChanged) return retryChanged;
    current = currentFrom(retry);
    if (current && journalOperationApplied(current, operation)) return { changed: true, transition: current, reconciled: true };
    throw new Error('transition journal phase or revision changed for the current owner');
  }

  async function advanceJournal(entry, state, extra = {}) {
    if (!entry.transition || typeof advanceTransition !== 'function') return { changed: true };
    const operation = { state, extra };
    const previous = entry.journalTail || Promise.resolve();
    const pending = previous.then(async () => {
      if (entry.journalUncertain) {
        const uncertain = entry.journalUncertain;
        await applyJournalOperation(entry, uncertain);
        entry.journalUncertain = null;
      }
      try { return await applyJournalOperation(entry, operation); }
      catch (error) {
        entry.journalUncertain = { ...operation, error };
        throw error;
      }
    });
    // The queue itself always drains; failure state remains separately represented by the
    // exact uncertain operation above and must be reconciled before another write can proceed.
    entry.journalTail = pending.then(() => undefined, () => undefined);
    return pending;
  }

  function settle(entry, state, reason, detail, extra = {}) {
    if (state === 'cancelled' || state === 'failed' || state === 'applied') {
      entry.controller?.abort();
      if (requestControllers.get(entry.req.ctm_session_id) === entry.controller) requestControllers.delete(entry.req.ctm_session_id);
    }
    if (state === 'cancelled' && entry.transition && typeof advanceTransition === 'function') {
      void advanceJournal(entry, 'cancelled', { reason: reason || 'cancelled' }).catch((error) => diagnostic(entry.req.ctm_session_id, 'lead-transition-cancel-journal-failed', { message: String(error?.message || error).slice(0, 200) }));
    }
    // terminal: observe() reads the plans BEFORE settling 'applied'
    effortPlans.delete(entry.req.id);
    routePlans.delete(entry.req.id);
    // Every terminal path (applied/failed/cancelled/superseded) goes through here: a queued
    // request's wake-up timer must not outlive the request it was armed for.
    if (entry.retryTimer) { clearTimeoutFn(entry.retryTimer); entry.retryTimer = null; }
    transition(entry, state, { reason: reason || null, detail: detail || '', settled_at: now(), ...extra });
    if (state === 'cancelled') cleanupStaged(entry);
  }

  // One wake-up timer per request, armed only when the park refusal carries a future clock
  // (`restore` protection). It fires at `retryAt` and re-runs the idle check exactly like a status
  // edge would. A status edge before then still works: notifyStatus is idempotent per request.
  function armRetry(entry, at) {
    if (!Number.isFinite(at) || at <= now()) return;
    if (entry.retryTimer) clearTimeoutFn(entry.retryTimer);
    entry.retryTimer = setTimeoutFn(() => {
      entry.retryTimer = null;
      void notifyStatus(entry.req.ctm_session_id);
    }, at - now());
    if (entry.retryTimer && typeof entry.retryTimer.unref === 'function') entry.retryTimer.unref();
  }

  function fail(entry, reason, detail, extra = {}) {
    entry.failureOutcome = { reason: reason || 'failed', detail: detail || '' };
    entry.req.failure_detail = detail || '';
    if (entry.transition && typeof advanceTransition === 'function') {
      void advanceJournal(entry, 'failed', { reason: String(reason || 'failed') }).catch((error) => diagnostic(entry.req.ctm_session_id, 'lead-transition-failure-journal-failed', { message: String(error?.message || error).slice(0, 200) }));
    }
    settle(entry, 'failed', reason, detail, extra);
    cleanupStaged(entry);
    void recoverAbandonedSource(entry);
  }

  function cleanupStaged(entry) {
    if (!entry?.stagedTarget || entry.stagedCleanupPromise) return entry?.stagedCleanupPromise || Promise.resolve(true);
    entry.stagedCleanupPromise = Promise.resolve().then(() => cleanupStagedTarget({
      sessionId: entry.req.ctm_session_id, stagedTarget: entry.stagedTarget,
      transition: entry.transition, sourceGeneration: entry.req.source_generation,
      targetGeneration: entry.transition?.targetGeneration,
    })).catch((error) => {
      diagnostic(entry.req.ctm_session_id, 'lead-transition-staged-token-cleanup-failed', { message: String(error?.message || error).slice(0, 200) });
      return false;
    });
    return entry.stagedCleanupPromise;
  }

  function recoverAbandonedSource(entry) {
    if (entry.targetServed) { diagnostic(entry.req.ctm_session_id, 'lead-transition-recovery-skipped-target-served', {}); return Promise.resolve({ ok: false, reason: 'target_served' }); }
    if (!entry.handoffStarted || (!entry.sourceParked && !entry.targetStarted) || entry.recovered || entry.recoveryPromise) return entry.recoveryPromise || Promise.resolve(null);
    entry.req.phase = 'recovering';
    entry.req.cancellable = false;
    entry.req.detail = 'Restoring the captured source provider lifetime.';
    emit(entry, 'recovering');
    entry.recoveryRunning = true;
    entry.recoveryPromise = Promise.resolve().then(() => cleanupStaged(entry)).then(() => recoverSource({
      sessionId: entry.req.ctm_session_id, source: entry.sourceInfo, transition: entry.transition,
      targetStarted: !!entry.targetStarted, targetOwner: entry.targetOwner || null,
    })).then((result) => {
      entry.recovered = !!result?.ok;
      if (!entry.recovered && recoveryRefusalIsTransient(result)) {
        // The target's first turn was refused
        // and this recovery ran while the server still called the session `running` (it went idle
        // 15 s later); the park refused it and recovery ended for good, leaving the session on a
        // target that cannot serve a turn. A busy refusal waits for the next idle edge instead,
        // exactly like the forward park (REQUEUE_PARK_CODES).
        entry.recoveryPromise = null;
        entry.recoveryAwaitingIdle = true;
        const cause = entry.failureOutcome?.detail || 'The requested target was not applied.';
        entry.req.detail = `${cause} The captured source provider is restored once the session is idle.`;
        diagnostic(entry.req.ctm_session_id, 'lead-transition-source-recovery-deferred', { protections: result.protections || [] });
        armRecoveryRetry(entry, Number(result.retryAt));
      } else if (!entry.recovered) {
        entry.req.recovery_reason = 'source_recovery_failed';
        diagnostic(entry.req.ctm_session_id, 'lead-transition-source-recovery-failed', { reason: String(result?.reason || 'unknown').slice(0, 120) });
        const cause = entry.failureOutcome?.detail || 'The requested target was not applied.';
        entry.req.detail = `${cause} The captured source provider could not be restored.`;
      } else {
        if (entry.req.state === 'cancelled') entry.req.detail = 'Cancelled; the original provider was restored.';
        else if (entry.failureOutcome?.detail) entry.req.detail = `${entry.failureOutcome.detail} The captured source provider was restored.`;
      }
      entry.req.phase = entry.req.state;
      emit(entry, entry.req.state);
      return result;
    }).catch((error) => {
      entry.req.recovery_reason = 'source_recovery_failed';
      const recoveryDetail = String(error?.message || error).slice(0, 200);
      const cause = entry.failureOutcome?.detail || 'The requested target was not applied.';
      entry.req.detail = `${cause} Source recovery failed: ${recoveryDetail}`;
      entry.req.phase = entry.req.state;
      diagnostic(entry.req.ctm_session_id, 'lead-source-recovery-failed', { message: recoveryDetail });
      emit(entry, entry.req.state);
      return { ok: false, reason: 'source_recovery_failed' };
    }).finally(() => { entry.recoveryRunning = false; });
    return entry.recoveryPromise || Promise.resolve(null);
  }

  function recoveryRefusalIsTransient(result) {
    const protections = Array.isArray(result?.protections) ? result.protections : [];
    return S.REQUEUE_PARK_CODES.has(String(result?.reason || '')) && !protections.some((p) => S.NON_TRANSIENT_PROTECTIONS.has(p));
  }

  function armRecoveryRetry(entry, at) {
    if (!Number.isFinite(at) || at <= now()) return;
    if (entry.recoveryRetryTimer) clearTimeoutFn(entry.recoveryRetryTimer);
    entry.recoveryRetryTimer = setTimeoutFn(() => {
      entry.recoveryRetryTimer = null;
      void notifyStatus(entry.req.ctm_session_id);
    }, at - now());
    if (entry.recoveryRetryTimer && typeof entry.recoveryRetryTimer.unref === 'function') entry.recoveryRetryTimer.unref();
  }

  // A recovery waiting for idle re-runs on the next idle edge, only while its request is still the
  // session's latest one: a new pick replaces the entry, and that pick's own park moves the target.
  function retryRecoveryWhenIdle(entry) {
    const id = entry.req.ctm_session_id;
    if (entry.recoveryCheck) { entry.recoveryEdgePending = true; return entry.recoveryCheck; }
    entry.recoveryCheck = Promise.resolve().then(async () => {
      for (let checkCount = 0; checkCount < 2; checkCount += 1) {
        entry.recoveryEdgePending = false;
        let idle = false;
        try { idle = (await isIdle(id)) === true; }
        catch (error) { diagnostic(id, 'lead-model-idle-check-failed', { message: String(error && error.message || error).slice(0, 200) }); }
        if (entries.get(id) !== entry || !entry.recoveryAwaitingIdle) return;
        if (idle) {
          entry.recoveryAwaitingIdle = false;
          if (entry.recoveryRetryTimer) { clearTimeoutFn(entry.recoveryRetryTimer); entry.recoveryRetryTimer = null; }
          if (entry.targetServed) return; // The target served a turn, so this recovery is spent.
          await recoverAbandonedSource(entry);
          return;
        }
        if (!entry.recoveryEdgePending) return;
      }
    }).finally(() => { entry.recoveryCheck = null; });
    return entry.recoveryCheck;
  }

  function isPending(entry) {
    return entry && ['preparing', 'queued', 'relaunching', 'awaiting_turn'].includes(entry.req.state);
  }

  function refuse(status, code, extra = {}) {
    return { ok: false, status, code, ...extra };
  }


  function get(sessionId) {
    const entry = entries.get(String(sessionId || ''));
    return entry ? publicRequest(entry.req) : null;
  }

  // The PURE source-recipe/context reconstruction lives in the approved helper; this wrapper keeps
  // the caller-owned route read (and its read-failure diagnostic) and the read ORDER in the controller.
  function reconstructTransitionSource({ sessionId, source, sourceLaunchContext, currentInfo = getSessionInfo(sessionId) } = {}) {
    let leadRoute = null;
    if (source?.routeId) {
      try { leadRoute = getLeadRoute(sessionId) || null; }
      catch (error) {
        diagnostic(sessionId, 'lead-transition-source-route-read-failed', { code: String(error?.code || 'route_read_failed').slice(0, 64) });
        return null;
      }
    }
    // The ACTUAL current live owner comes from the SAME injected capture -- never the immutable
    // APPROVED source metadata and never legacy info's physical counter.
    const liveCapture = typeof captureActionContext === 'function' ? captureActionContext(sessionId) : null;
    const liveOwner = liveCapture?.isCurrent?.() === true ? liveCapture.owner : null;
    return S.reconstructSessionModelTransitionSource({ sessionId, source, sourceLaunchContext, currentInfo, liveOwner, leadRoute });
  }

  function adoptAwaitingTransition({ sessionId, transition: persisted, actual, routeOwnership = null, sourceLaunchContext } = {}) {
    const id = String(sessionId || '');
    const info = getSessionInfo(id);
    // The PURE descriptor owns every data-only shape/receipt/approval/action-key/effort/route-plan
    // decision; this function owns the orchestration the helper may not: entry/revision-map mutation,
    // the AbortController, the plan maps and the emit.
    const descriptor = S.buildRecoveredSessionModelDescriptor({ sessionId: id, persisted, actual, routeOwnership, info, nowMs: now() });
    if (!descriptor.ok) return { ok: false, reason: descriptor.reason };
    const transitionId = descriptor.transition.transitionId;
    const existing = entries.get(id);
    if (existing?.transition?.transitionId === transitionId && existing.req.state === 'awaiting_turn') {
      return { ok: true, request: publicRequest(existing.req), alreadyAdopted: true };
    }
    // A malformed checkpoint refuses BEFORE any entry/revision-map mutation.
    let checkpoint = null;
    try { checkpoint = typeof persisted.checkpoint === 'string' ? JSON.parse(persisted.checkpoint) : persisted.checkpoint; }
    catch { return { ok: false, reason: 'transition_checkpoint_invalid' }; }
    const source = persisted?.source_recipe || persisted?.sourceRecipe;
    // The APPROVED source metadata is NOT live proof: the wrapper resolves the ACTUAL current owner
    // through the injected capture and only an actually-current source may lend its private material.
    const reconstructed = reconstructTransitionSource({ sessionId: id, source, sourceLaunchContext, currentInfo: info });
    // NEVER borrow the target session's argv/environment as an executable source: an unavailable
    // reconstruction stays null and the existing typed recovery refusal reports it.
    const sourceInfo = reconstructed ? { ...info, ...reconstructed } : null;
    const requestRevision = (requestRevisions.get(id) || 0) + 1;
    requestRevisions.set(id, requestRevision);
    const req = { ...descriptor.req, revision: requestRevision };
    const entry = {
      req, check: null, edgePending: false, retryTimer: null, tail: Promise.resolve(),
      revision: requestRevision, controller: new AbortController(), sourceThreadId: source.providerThreadId,
      actionKey: descriptor.actionKey,
      sourceStillMatches: () => false, sourceInfo, transition: descriptor.transition,
      historyPreparation: { ok: true, action: 'fork', checkpoint: checkpoint ? JSON.stringify(checkpoint) : null },
      targetOwner: descriptor.targetOwner,
      targetStarted: true, handoffStarted: true, sourceParked: true, recovered: false,
      ...(descriptor.routePlan ? { stagedTarget: { preparedLeadRoute: { ownership: routeOwnership } } } : {}),
    };
    entry.targetCapture = typeof captureActionContext === 'function' ? captureActionContext(id) : null;
    entries.set(id, entry);
    if (existing && existing !== entry) resolveTerminalWaiters(existing, { state: 'unknown' });
    effortPlans.set(transitionId, descriptor.effortPlan);
    if (descriptor.routePlan) routePlans.set(transitionId, descriptor.routePlan);
    emit(entry, 'awaiting_turn');
    return { ok: true, request: publicRequest(req) };
  }

  async function recoverUnownedTransition({ sessionId, transition: persisted, actual, sourceLaunchContext } = {}) {
    const id = String(sessionId || '');
    const source = persisted?.source_recipe || persisted?.sourceRecipe;
    if (!id || !source || !source.providerThreadId || typeof recoverSource !== 'function') {
      return { ok: false, reason: 'transition_source_recipe_unavailable' };
    }
    const sourceInfo = reconstructTransitionSource({ sessionId: id, source, sourceLaunchContext });
    if (!sourceInfo) return { ok: false, reason: 'transition_source_recipe_unavailable' };
    // RAW receipt values: a supplied started-target generation is never Number-coerced.
    return recoverSource({ sessionId: id, targetStarted: !!actual, targetOwner: actual ? {
      processGeneration: actual.processGeneration, providerThreadId: String(actual.providerThreadId || ''),
    } : null, transition: persisted,
      source: sourceInfo });
  }

  async function reconcileUnownedTransition({ sessionId, transition: persisted, stagedToken = null,
    reason = 'host_transition_owner_unavailable' } = {}) {
    const id = String(sessionId || '');
    const transitionId = String(persisted?.transition_id || persisted?.transitionId || '');
    const revision = Number(persisted?.revision);
    const sourceGeneration = Number(persisted?.source_generation ?? persisted?.sourceGeneration);
    if (!id || !transitionId || !Number.isSafeInteger(revision) || !Number.isSafeInteger(sourceGeneration)) {
      return { ok: false, reason: 'transition_owner_unavailable' };
    }
    if (S.ACTIVE_JOURNAL_STATES.has(persisted.state)) {
      const result = await advanceTransition({ transitionId, expectedRevision: revision,
        expectedGeneration: sourceGeneration, state: 'failed', reason: String(reason).slice(0, 80) });
      if (!result?.changed) return { ok: false, reason: 'transition_owner_changed' };
    }
    if (stagedToken?.token) {
      const ownership = { token: stagedToken.token,
        processGeneration: Number(stagedToken.process_generation ?? stagedToken.generation),
        transitionId, staged: true, routeId: stagedToken.route_id || stagedToken.routeId,
        model: stagedToken.model, providerThreadId: stagedToken.provider_thread_id || stagedToken.providerThreadId,
        profileFingerprint: stagedToken.profile_fingerprint || stagedToken.profileFingerprint || null,
        factsRevision: stagedToken.facts_revision || stagedToken.factsRevision || null };
      await cleanupStagedTarget({ sessionId: id, stagedTarget: { preparedLeadRoute: { ownership } },
        transition: { transitionId }, sourceGeneration, targetGeneration: ownership.processGeneration });
    }
    return { ok: true, terminalized: true };
  }

  function cancel(sessionId) {
    const id = String(sessionId || '');
    const entry = entries.get(id);
    if (!entry) {
      const controller = requestControllers.get(id);
      if (!controller) return refuse(404, 'no_lead_request');
      controller.abort();
      requestControllers.delete(id);
      requestRevisions.set(id, (requestRevisions.get(id) || 0) + 1);
      return { ok: true, cancelled: true };
    }
    if (entry.confirmationPromise) return refuse(409, 'lead_transition_committing', { request: publicRequest(entry.req) });
    const state = entry.req.state;
    if (state === 'preparing' || state === 'queued' || state === 'relaunching' || state === 'awaiting_turn') {
      requestControllers.delete(String(sessionId || ''));
      settle(entry, 'cancelled', null, 'cancelled by the user');
      void recoverAbandonedSource(entry);
      return { ok: true, request: publicRequest(entry.req) };
    }
    return { ok: true, request: publicRequest(entry.req) }; // already settled: nothing to cancel
  }

  // The status bus reports a status edge for a session: a queued request re-checks the server's
  // idle verdict and fires at most once. An edge that arrives while a check or a relaunch is in
  // flight is remembered, so a request re-queued by a late park refusal is re-checked once.
  function notifyStatus(sessionId) {
    const id = String(sessionId || '');
    const entry = entries.get(id);
    if (entry?.recoveryAwaitingIdle) return retryRecoveryWhenIdle(entry);
    if (!entry || !['queued', 'relaunching'].includes(entry.req.state)) return Promise.resolve();
    if (entry.check || entry.req.state === 'relaunching') { entry.edgePending = true; return entry.check || entry.tail; }
    return tryFire(id);
  }

  // One idle-check loop per request at a time (`entry.check`): edges that arrive meanwhile only
  // set `edgePending`, so a flapping status can never start a second relaunch.
  function tryFire(sessionId) {
    const entry = entries.get(sessionId);
    if (!entry || entry.req.state !== 'queued') return Promise.resolve();
    if (entry.check) return entry.check;
    entry.check = Promise.resolve().then(async () => {
      // A burst is coalesced into at most one immediate follow-up read. A host idle
      // reader that synchronously emits another status edge must not keep this microtask
      // chain alive forever; any later edge can start a fresh drain after this one ends.
      for (let checkCount = 0; checkCount < 2; checkCount += 1) {
        entry.edgePending = false;
        let idle = false;
        try { idle = (await isIdle(sessionId)) === true; }
        catch (error) { diagnostic(sessionId, 'lead-model-idle-check-failed', { message: String(error && error.message || error).slice(0, 200) }); }
        if (entries.get(sessionId) !== entry || entry.req.state !== 'queued') return;
        if (idle) {
          // Claim the request synchronously: every later edge sees `relaunching` and does nothing.
          transition(entry, 'relaunching', { detail: 'Restarting the session on the requested model.' });
          entry.tail = relaunch(entry).then(() => {
            if (entry.edgePending && entry.req.state === 'queued') return tryFire(sessionId);
            return undefined;
          });
          return publicRequest(entry.req); // the answer to the click: `relaunching`, not whatever it is by the time the caller resumes
        }
        if (entry.edgePending) continue;
        // Nothing is pending, so this refusal must be re-checked on a timer -- not abandoned.
        recheckIdleAbandonment(entry, { armRetry, fail, now });
        return;
      }
    }).finally(() => { entry.check = null; });
    return entry.check;
  }

  function withDeadline(promise, entry) {
    let timer = null;
    const signal = entry.controller?.signal;
    let onAbort = null;
    const aborted = new Promise((resolve) => {
      if (!signal) return;
      onAbort = () => resolve({ aborted: true });
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    const deadline = new Promise((resolve) => {
      timer = setTimeoutFn(() => { resolve({ timedOut: true }); entry.controller?.abort(); }, relaunchDeadlineMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    return Promise.race([promise, deadline, aborted]).finally(() => {
      clearTimeoutFn(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    });
  }

  async function runRelaunch(entry) {
    const sessionId = entry.req.ctm_session_id;
    // After the deadline fires the request is already failed; a late step must not touch it.
    const live = () => entry.req.state === 'relaunching' && requestRevisions.get(sessionId) === entry.revision && !entry.controller?.signal.aborted;
    let info = getSessionInfo(sessionId);
    if (!info || pstripBrackets.unsupportedReason(info)) {
      fail(entry, 'relaunch_failed', 'This session is no longer available for a model switch.');
      return;
    }
    // The canonical SOURCE authority is the entry's ORIGINAL private predicate/captured tuple --
    // never the legacy info fallback, whose positive-generation preference would reject a canonical
    // 0 against an independent physical 12 AFTER a successful claim. `info` stays availability
    // metadata only.
    if (!entry.sourceStillMatches()) {
      fail(entry, 'lead_source_changed', 'The source provider lifetime changed before this switch could start.');
      return;
    }
    if (entry.historyPreparation?.action === 'fork') {
      let fresh;
      try { fresh = await revalidateHistoryBeforePark({ sessionId, source: entry.sourceInfo,
        historyPreparation: entry.historyPreparation, signal: entry.controller?.signal }); }
      catch (error) { fresh = { ok: false, reason: error?.code || 'history_revalidation_failed' }; }
      if (!live()) return;
      if (!fresh?.ok) {
        fail(entry, fresh?.reason || 'source_checkpoint_changed_before_park', 'The source history changed after verification; the provider was not parked.');
        return;
      }
    }
    info = getSessionInfo(sessionId);
    if (!live()) return;
    if (!info || !entry.sourceStillMatches()) {
      fail(entry, 'lead_source_changed', 'The source provider lifetime changed while the handoff was being prepared.');
      return;
    }
    // After history revalidation and immediately before the park, the durable intent revision
    // is re-read asynchronously and the ORIGINAL private source capture is rechecked. A refusal here
    // parks nothing and writes no default.
    if (entry.capture && typeof readModelIntent === 'function') {
      const preParkIntent = await S.readSessionModelActionIntent({
        sessionId, expectedIntentRevision: entry.req.expected_intent_revision, readModelIntent,
        isCurrent: typeof entry.capture.isCurrent === 'function' ? () => entry.capture.isCurrent() : undefined,
      });
      if (!live()) return;
      if (!preParkIntent.ok) {
        const extra = preParkIntent.intent_revision !== undefined || preParkIntent.intent !== undefined
          ? { intent_revision: preParkIntent.intent_revision, intent: preParkIntent.intent } : {};
        fail(entry, preParkIntent.code, 'The durable model intent changed before the handoff started.', extra);
        return;
      }
      if (!entry.sourceStillMatches()) {
        fail(entry, 'lead_source_changed', 'The source provider lifetime changed while the handoff was being prepared.');
        return;
      }
    }
    if (info.live) {
      entry.handoffStarted = true;
      let parked;
      try { parked = await park(sessionId, { manual: true, relaunch: true, reason: 'model', signal: entry.controller?.signal,
        revision: entry.revision, sourceGeneration: entry.req.source_generation, sourceProviderThreadId: entry.sourceThreadId }); }
      catch (error) {
        if (live()) fail(entry, 'relaunch_failed', `The session could not be restarted: ${String(error && error.message || error).slice(0, 200)}`);
        else { entry.sourceParked = true; await recoverAbandonedSource(entry); }
        return;
      }
      const parkSucceeded = parked && (parked.ok === true || parked.alreadyParked === true);
      if (parkSucceeded) entry.sourceParked = true;
      if (!live()) { if (entry.sourceParked) await recoverAbandonedSource(entry); return; }
      if (!parked || (parked.ok !== true && parked.alreadyParked !== true)) {
        resolveParkRefusal(entry, parked, { transition, armRetry, fail, now });
        return;
      }
    } else {
      entry.handoffStarted = true;
      entry.sourceParked = true;
    }
    if (entry.transition) {
      try { await advanceJournal(entry, 'handing_off'); }
      catch (error) {
        fail(entry, 'transition_journal_failed', String(error?.message || error).slice(0, 200));
        return;
      }
      if (!live()) { await recoverAbandonedSource(entry); return; }
    }
    if (entry.transition && entry.historyPreparation?.action === 'fork') {
      if (!live()) { await recoverAbandonedSource(entry); return; }
      let handoff;
      try {
        handoff = await finalizeHistoryHandoff({
          sessionId, transition: entry.transition, historyPreparation: entry.historyPreparation,
          targetPlan: entry.targetPlan, stagedTarget: entry.stagedTarget, source: entry.sourceInfo,
          routePlan: routePlans.get(entry.req.id) || null, signal: entry.controller?.signal,
        });
      } catch (error) { handoff = { ok: false, reason: error?.code || 'history_finalization_failed' }; }
      if (!live()) { await recoverAbandonedSource(entry); return; }
      if (!handoff || handoff.ok !== true) {
        const reason = handoff?.reason || 'history_finalization_failed';
        fail(entry, reason, S.historyPreparationMessage(reason, handoff?.message, { postPark: true }));
        return;
      }
      entry.targetPlan = handoff.targetPlan;
      entry.transition = handoff.transition;
      const currentRoutePlan = routePlans.get(entry.req.id);
      if (currentRoutePlan && handoff.preparedLeadRoute) {
        currentRoutePlan.providerThreadId = handoff.preparedLeadRoute.providerThreadId;
        currentRoutePlan.preparedLeadRoute = handoff.preparedLeadRoute;
      }
    }
    let started = false;
    let errorMessage = '';
    const plan = effortPlans.get(entry.req.id) || { launch: undefined };
    // What rides this ONE restore: a routed request launches on its gateway route; a native
    // request on a session that currently HAS a stored route must say `null` explicitly so the
    // launch drops the route env (the stored row would otherwise re-apply); an effort-only request
    // omits the key entirely so the stored row keeps applying.
    const routePlan = routePlans.get(entry.req.id) || null;
    if (entry.historyPreparation?.action === 'fork') {
      const profile = routePlan?.preparedLeadRoute?.profile;
      if (!profile || typeof entry.historyPreparation.revalidateTargetProfile !== 'function'
          || typeof entry.historyPreparation.revalidateSourceConfig !== 'function') {
        const reason = !profile || typeof entry.historyPreparation.revalidateTargetProfile !== 'function'
          ? 'target_compaction_hash_unknown' : 'source_config_policy_unqualified';
        fail(entry, reason, S.historyPreparationMessage(reason, '', { postPark: true }));
        return;
      }
      let profileCheck, configCheck;
      try {
        profileCheck = await entry.historyPreparation.revalidateTargetProfile(profile);
        configCheck = await entry.historyPreparation.revalidateSourceConfig();
      } catch (error) { profileCheck = { ok: false, reason: error?.code || 'target_compaction_hash_unknown' }; }
      if (!live()) { await recoverAbandonedSource(entry); return; }
      if (!profileCheck?.ok || !configCheck?.ok) {
        const reason = profileCheck?.reason || configCheck?.reason || 'target_compaction_hash_unknown';
        fail(entry, reason, S.historyPreparationMessage(reason, '', { postPark: true }));
        return;
      }
    }
    let leadRouteOpt;
    if (routePlan) leadRouteOpt = { launchLeadRoute: {
      routeId: routePlan.routeId, model: routePlan.model, contextWindow: routePlan.contextWindow,
      ...(routePlan.deployment ? { deployment: routePlan.deployment } : {}),
      ...(routePlan.metadataRevision ? { metadataRevision: routePlan.metadataRevision } : {}),
      ...(routePlan.providerThreadId ? { providerThreadId: routePlan.providerThreadId } : {}),
      ...(routePlan.preparedLeadRoute ? { preparedPlan: routePlan.preparedLeadRoute } : {}),
      ...(routePlan.preparedLeadRoute && entry.transition ? {
        transitionId: entry.transition.transitionId,
        transitionRevision: entry.transition.revision,
        sourceGeneration: entry.transition.sourceGeneration,
        targetGeneration: entry.transition.targetGeneration,
        profileFingerprint: routePlan.preparedLeadRoute.profile?.fingerprint || null,
        factsRevision: routePlan.preparedLeadRoute.profile?.factsRevision || routePlan.deployment?.factsRevision || null,
      } : {}),
    } };
    else if (!entry.req.effort_only && getLeadRoute(sessionId)) leadRouteOpt = { launchLeadRoute: null };
    else leadRouteOpt = {};
    try {
      const restoreOptions = {
        ...(entry.req.effort_only ? {} : { launchModelOverride: entry.req.model_id }),
        ...(plan.launch !== undefined ? { launchEffortOverride: plan.launch } : {}),
        ...leadRouteOpt,
        signal: entry.controller?.signal,
        revision: entry.revision,
        sourceGeneration: entry.req.source_generation,
        ...(entry.targetPlan?.launchPlan ? { preparedLaunchPlan: entry.targetPlan.launchPlan } : {}),
        source: 'lead-model',
      };
      if (entry.transition) Object.defineProperty(restoreOptions, 'leadModelTransition', {
        value: { transitionId: entry.transition.transitionId,
          revision: entry.transition.revision, sourceGeneration: entry.transition.sourceGeneration,
          targetGeneration: entry.transition.targetGeneration },
        enumerable: false,
      });
      started = (await restore(sessionId, restoreOptions)) === true;
    }
    catch (error) { errorMessage = String(error && error.message || error).slice(0, 200); }
    if (started) entry.targetStarted = true;
    if (!live()) { await recoverAbandonedSource(entry); return; }
    if (!started) {
      fail(entry, 'relaunch_failed', errorMessage ? `The session could not be restarted: ${errorMessage}` : 'The session did not restart on the requested model.');
      return;
    }
    const targetInfo = getSessionInfo(sessionId);
    if (targetInfo) {
      entry.targetOwner = {
        processGeneration: Number(targetInfo.processGeneration ?? targetInfo.generation ?? 0),
        providerThreadId: String(targetInfo.providerThreadId || targetInfo.resumeId || ''),
        profileFingerprint: targetInfo.profileFingerprint || null,
        factsRevision: targetInfo.factsRevision || null,
        routeId: targetInfo.routeId || null,
      };
      const actualGeneration = entry.targetPlan?.generation;
      if (Number.isSafeInteger(actualGeneration) && actualGeneration > 0 && entry.targetOwner.processGeneration !== actualGeneration) {
        fail(entry, 'target_generation_mismatch', 'The launched provider lifetime did not match its prepared generation.');
        return;
      }
      // Only an actual started receipt proves a public target owner: the exact four-core tuple, or
      // nothing at all. A requested label or a prepared plan is never promoted to authority.
      if (Number.isSafeInteger(actualGeneration) && actualGeneration > 0
          && entry.targetOwner.processGeneration === actualGeneration && entry.targetOwner.providerThreadId) {
        entry.req.target_owner = {
          ctmSessionId: sessionId, agentType: info.agent,
          providerSessionId: entry.targetOwner.providerThreadId,
          processGeneration: entry.targetOwner.processGeneration,
        };
        // The EXACT actual target lifetime, captured for the phase-aware same-key reuse proof.
        entry.targetCapture = typeof captureActionContext === 'function' ? captureActionContext(sessionId) : null;
      }
      const routePlan = routePlans.get(entry.req.id);
      if (routePlan && targetInfo.tokenOwnership) routePlan.ownership = targetInfo.tokenOwnership;
    }
    try { await advanceJournal(entry, 'awaiting_turn'); }
    catch (error) {
      fail(entry, 'transition_journal_failed', String(error?.message || error).slice(0, 200));
      return;
    }
    transition(entry, 'awaiting_turn', { relaunched_at: now(), detail: 'Restarted; the model is confirmed on the next turn.' });
  }

  async function relaunch(entry) {
    try {
      const outcome = await withDeadline(runRelaunch(entry), entry);
      if (outcome && outcome.timedOut && entry.req.state === 'relaunching') {
        fail(entry, 'relaunch_failed', `relaunch did not finish within ${Math.round(relaunchDeadlineMs / 1000)}s`);
      }
    } catch (error) {
      if (entry.req.state === 'relaunching') fail(entry, 'relaunch_failed', String(error && error.message || error).slice(0, 200));
    }
  }

  /**
   * A model observation for a session. Only a TURN-source observation made strictly after the
   * relaunch can settle an `awaiting_turn` request; everything else is ignored.
   * @param {string} sessionId
   * @param {{ model: string, source: string, observedAtMs: number, outcome?: string, error?: string|null }} obs
   */
  async function observe(sessionId, obs) {
    const entry = entries.get(String(sessionId || ''));
    if (!entry || entry.req.state !== 'awaiting_turn') return { settled: false, ignored: 'not_awaiting' };
    const confirmationRevision = entry.revision;
    if (entry.confirmationPromise) {
      await entry.confirmationPromise;
      if (entries.get(String(sessionId || '')) !== entry || entry.revision !== confirmationRevision || entry.req.state !== 'awaiting_turn') {
        return { settled: entry.req.state === 'applied', state: entry.req.state, ignored: 'confirmation_already_settled' };
      }
    }
    const req = entry.req;
    if (!obs || obs.source !== S.TURN_SOURCES[req.agent]) return { settled: false, ignored: 'not_a_turn_source' };
    const expectedOwner = entry.targetOwner;
    if (expectedOwner && expectedOwner.processGeneration > 0) {
      if (Number(obs.processGeneration) !== expectedOwner.processGeneration) return { settled: false, ignored: 'process_generation_mismatch' };
      if (String(obs.providerThreadId || '') !== expectedOwner.providerThreadId) return { settled: false, ignored: 'provider_thread_mismatch' };
      if (!Object.hasOwn(obs, 'routeId') || (obs.routeId || null) !== expectedOwner.routeId) return { settled: false, ignored: 'route_mismatch' };
      if (!Object.hasOwn(obs, 'profileFingerprint') || (obs.profileFingerprint || null) !== expectedOwner.profileFingerprint) return { settled: false, ignored: 'profile_mismatch' };
      if (!Object.hasOwn(obs, 'factsRevision') || (obs.factsRevision || null) !== expectedOwner.factsRevision) return { settled: false, ignored: 'facts_revision_mismatch' };
      if (typeof obs.turnId !== 'string' || !obs.turnId.trim()) return { settled: false, ignored: 'turn_id_missing' };
    }
    const at = Number(obs.observedAtMs);
    if (!Number.isFinite(at) || at <= Number(req.relaunched_at)) return { settled: false, ignored: 'not_after_relaunch' };
    if (ppivot.isSuccessfulTurn(req.agent, obs)) entry.targetServed = true; // The pivot.
    /*
     * A Claude first turn the API REFUSED is a positive failure the transcript already
     * records (an `isApiErrorMessage` assistant row), so it is decided HERE -- after the owner checks
     * and the post-relaunch check, and BEFORE `no_model`, because a refusal carries no model name by
     * construction and used to be swallowed as "no observation yet". A permanent status ends the
     * switch and the existing failure path restores the captured source; a transient one leaves the
     * request in `awaiting_turn` for the next successful turn to commit.
     */
    if (req.agent === 'claude' && obs.outcome === 'failed') {
      if (S.PERMANENT_TURN_FAILURE_STATUSES.has(Number(obs.apiErrorStatus))) {
        fail(entry, 'turn_failed', `Claude rejected the first turn after the restart: API Error ${obs.apiErrorStatus}. Pick another model.`, { observed_source: obs.source });
        return { settled: true, state: 'failed' };
      }
      return { settled: false, ignored: 'turn_failed_transient' };
    }
    const model = String(obs.model || '').trim();
    if (!model) return { settled: false, ignored: 'no_model' };
    const observedEffort = typeof obs.effort === 'string' && obs.effort.trim() ? obs.effort.trim().toLowerCase() : null;
    const observed = { observed_model: model, observed_effort: observedEffort, observed_source: obs.source };
    // An effort-only request keeps the session's own model (no model flag), whose recorded id may
    // be stale, so only a model switch checks the model.
    if (!req.effort_only && !pstripBrackets.modelsMatch(req.agent, req.model_id, model)) {
      fail(entry, 'model_mismatch', `The session is running ${model}; CTM keeps it.`, observed);
      return { settled: true, state: 'failed' };
    }
    // Codex writes turn_context BEFORE the API call, so a refused model still leaves one: Codex
    // observations carry the turn's outcome and only a COMPLETED turn confirms (a Claude
    // observation has no outcome; its refused turns never carry the requested model).
    if (obs.outcome !== undefined) {
      if (obs.outcome === 'failed') {
        fail(entry, 'turn_failed', `Codex rejected the first turn after the restart: ${String(obs.error || '').replace(/[.\s]+$/, '') || 'unknown error'}. Pick another model.`, observed);
        return { settled: true, state: 'failed' };
      }
      if (obs.outcome !== 'completed') return { settled: false, ignored: 'turn_not_complete' };
    }
    const plan = ppivot.effortPlanFor(req, observedEffort, effortPlans);
    // Read the routed plan BEFORE settle() drops it. A routed confirm writes the session's
    // route row; a native confirm deletes it (the switch away from the gateway must stick too).
    const routePlan = routePlans.get(req.id) || null;
    let resolveConfirmation;
    const confirmation = new Promise((resolve) => { resolveConfirmation = resolve; });
    entry.confirmationPromise = confirmation;
    entry.req.cancellable = false;
    emit(entry, 'awaiting_turn');
    void (async () => {
    let commitProjection = null;
    try {
      if (typeof commitTransition === 'function' && entry.transition) {
        const result = await commitTransition({ entry, observation: obs, routePlan, effortPlan: plan });
        if (!result || result.committed !== true) {
          // The store's typed commit conflicts (model_owner_changed / model_revision_changed /
          // model_effort_changed) keep their code AND their validated intent context. They never
          // fall through to a fallback effort/route writer or to the Codex default writer.
          const code = typeof result?.code === 'string' && result.code ? result.code : null;
          if (!code) throw new Error('confirmed turn did not match the active owner revision');
          // Published only when the validated intent pair agrees; never raw reply contents.
          const extra = S.projectSessionModelConflictContext(result);
          if (entries.get(String(sessionId || '')) === entry && entry.revision === confirmationRevision
              && entry.req.state === 'awaiting_turn') {
            fail(entry, code, `The confirmed model state could not be committed: ${code}.`, extra);
          }
          return { settled: entry.req.state === 'failed', state: entry.req.state };
        }
        commitProjection = result.projection || null;
      } else {
        if (plan.action !== 'none') await persistEffort(req.ctm_session_id, req.agent, plan.action === 'set' ? plan.value : null);
        if (routePlan || !req.effort_only) {
          await persistLeadRoute(req.ctm_session_id, req.agent, routePlan ? {
            routeId: routePlan.routeId, model: routePlan.model, display: routePlan.display,
            contextWindow: routePlan.contextWindow, profileFingerprint: routePlan.profileFingerprint || null,
            factsRevision: routePlan.deployment?.factsRevision || null,
            processGeneration: routePlan.processGeneration || null, transitionId: entry.transition?.transitionId || null,
          } : null);
        }
      }
    } catch (error) {
      diagnostic(req.ctm_session_id, 'lead-transition-commit-failed', { message: String(error && error.message || error).slice(0, 200) });
      if (entries.get(String(sessionId || '')) === entry && entry.revision === confirmationRevision && entry.req.state === 'awaiting_turn') {
        fail(entry, 'transition_commit_failed', 'The provider turn completed, but its confirmed model state could not be committed safely.');
      }
      return { settled: entry.req.state === 'failed', state: entry.req.state };
    }
    if (entries.get(String(sessionId || '')) !== entry || entry.revision !== confirmationRevision || entry.req.state !== 'awaiting_turn') {
      return { settled: entry.req.state === 'applied', state: entry.req.state, ignored: 'confirmation_owner_changed' };
    }
    settle(entry, 'applied', null, commitProjection?.state === 'stale-target-owner'
      ? 'The completed target turn was committed, but the live session owner changed before its in-memory route token could be attached.'
      : ppivot.appliedDetail(ppivot.effortNote(req, observedEffort)), observed);
    if (req.scope === 'session+default' && req.agent === 'codex') {
      let written;
      try {
        written = await writeCodexDefault(req.model_id);
        if (written && written.state === 'written' && req.effort) written = await writeCodexDefaultEffort(req.effort);
      }
      catch (error) { written = { state: 'failed', error: String(error && error.message || error) }; }
      if (written && written.state === 'written') {
        transition(entry, 'applied', { detail: 'Confirmed by the first turn after the restart; the Codex default model was saved.' });
      } else {
        transition(entry, 'applied', {
          reason: 'default_write_failed',
          detail: `Confirmed by the first turn after the restart, but the Codex default model was not saved (${String(written && (written.error || written.reason) || 'unknown').slice(0, 160)}).`,
        });
      }
    }
    return { settled: true, state: 'applied' };
    })().then(resolveConfirmation, (error) => {
      diagnostic(req.ctm_session_id, 'lead-transition-commit-failed', { message: String(error && error.message || error).slice(0, 200) });
      if (entries.get(String(sessionId || '')) === entry && entry.revision === confirmationRevision && entry.req.state === 'awaiting_turn') {
        fail(entry, 'transition_commit_failed', 'The provider turn completed, but its confirmed model state could not be committed safely.');
      }
      resolveConfirmation({ settled: entry.req.state === 'failed', state: entry.req.state });
    });
    try { return await confirmation; }
    finally { if (entry.confirmationPromise === confirmation) entry.confirmationPromise = null; }
  }

  function observeSelection(sessionId, obs) {
    const entry = entries.get(String(sessionId || ''));
    if (!entry || entry.req.state !== 'awaiting_turn') return { settled: false, ignored: 'not_awaiting' };
    if (!obs || !S.NATIVE_SELECTION_SOURCES.has(obs.source)) return { settled: false, ignored: 'not_a_native_selection' };
    const at = Number(obs.observedAtMs);
    if (!Number.isFinite(at) || at <= Number(entry.req.relaunched_at)) return { settled: false, ignored: 'not_after_relaunch' };
    if (entry.req.effort_only) return { settled: false, ignored: 'effort_only' };
    const model = String(obs.value || obs.model || '').trim();
    if (!model) return { settled: false, ignored: 'no_model' };
    if (pstripBrackets.modelsMatch(entry.req.agent, entry.req.model_id, model)) return { settled: false, ignored: 'matching_native_selection' };
    entry.targetServed = true; // pivot: the user picked this model on the live target.
    fail(entry, 'native_selection_changed', `The session was switched to ${model} in the session; CTM keeps it.`, {
      observed_model: model, observed_source: obs.source,
    });
    return { settled: true, state: 'failed' };
  }

  // True while a request is waiting for the first post-relaunch turn (what the observer asks for).
  function wantsObservation(sessionId) {
    const entry = entries.get(String(sessionId || ''));
    return !!entry && entry.req.state === 'awaiting_turn';
  }

  /**
   * Presumed abort: a restore found a transition this controller still holds in memory in
   * `awaiting_turn`: the target was never confirmed by a turn, so the switch is abandoned and the
   * ordinary failure path restores the captured source. Only an in-memory `awaiting_turn` entry is a
   * side effect; anything else is a typed no-op so the caller can fall back to the journal.
   * @param {string} sessionId
   * @param {string} reason
   */
  function abandonUnconfirmedTarget(sessionId, reason = 'target_unconfirmed_presumed_abort') {
    const entry = entries.get(String(sessionId || ''));
    if (!entry || entry.req.state !== 'awaiting_turn') return { ok: false, reason: 'not_awaiting' };
    fail(entry, reason, 'The switch was never confirmed by a turn before the session stopped; the original model is restored. Pick the model again to retry.');
    return { ok: true, state: 'failed' };
  }

  // Resolves when the in-flight relaunch (if any) has finished. For tests and shutdown.
  async function settled(sessionId) {
    const entry = entries.get(String(sessionId || ''));
    if (!entry) return;
    for (let pass = 0; pass < 4; pass += 1) {
      const check = entry.check;
      if (check) await check;
      const tail = entry.tail;
      await tail;
      const journalTail = entry.journalTail;
      if (journalTail) await journalTail;
      if (entry.journalUncertain) throw entry.journalUncertain.error || new Error('transition journal outcome is unknown');
      const recovery = entry.recoveryPromise;
      if (recovery) await recovery;
      const claim = entry.claimPromise;
      if (claim) await claim;
      const stage = entry.stagePromise;
      if (stage) await stage;
      const cleanup = entry.stagedCleanupPromise;
      if (cleanup) await cleanup;
      const confirmation = entry.confirmationPromise;
      if (confirmation) await confirmation;
      if (entry.check === null && entry.tail === tail && entry.journalTail === journalTail && entry.recoveryPromise === recovery
          && entry.claimPromise === claim && entry.stagePromise === stage
          && entry.stagedCleanupPromise === cleanup && entry.confirmationPromise === confirmation) return;
    }
  }

  return { request, get, cancel, notifyStatus, observe, observeSelection, wantsObservation, hasPendingSwitch: (sessionId) => ppivot.hasPendingSwitch(entries, sessionId), ownsParkedSession: (sessionId) => ppivot.ownsParkedSession(entries, sessionId), settled, awaitSettled: (sessionId, requestId) => awaitSettledFor(entries, sessionId, requestId),
    abandonUnconfirmedTarget, adoptAwaitingTransition, recoverUnownedTransition, reconcileUnownedTransition,
    _effortPlanCount: () => effortPlans.size };
}
exports.createLeadModelSwitch = createLeadModelSwitch;
