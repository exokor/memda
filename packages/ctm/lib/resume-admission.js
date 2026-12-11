'use strict';

// Consolidation of the 9 resume/restore
// admission-policy modules that had grown one-file-per-rule with no shared owner
// (resume-storm-budget, resume-drain-gate, resume-drain-diet, resume-hard-ceiling
// resume-exit-policy, restore-storm, restore-backoff, restore-policy,
// restore-auto-resume-policy). Each rung below is the ORIGINAL module's code, unchanged, kept
// under its own header comment for provenance. `resumeAdmission` groups them as named rungs of
// one policy object; the flat exports at the bottom keep every original function name so
// server.js's call sites do not have to churn.

const { monitorEventLoopDelay } = require('node:perf_hooks');
const { createRetryPolicy, invariant } = require('./kernel');
const { isAbnormalExit } = require('./exit-verdict'); // The ONE exit verdict (own module: this file sits on its 967-line ratchet), re-exported below

// ============================================================================================
// Rung: resume-storm-budget — storm shaping for provider-CLI resume concurrency.
// ============================================================================================
//
// A background restore drain that fires many concurrent Codex/Claude resumes against
// large rollouts multiplies frame time — the CLI's own
// transcript parse competes with everything else on the box. This budget bounds how many
// LARGE-transcript resumes may be actively resuming (spawned, not yet past first-frame/
// first-output/exit) at once:
//
//   - Small transcripts (<= thresholdBytes) are never gated — unlimited concurrency.
//   - Large transcripts from a BACKGROUND origin (the post-restore drain) are capped at
//     `limit` concurrent and QUEUE (FIFO hand-off, like lib/async-semaphore.js) past that.
//   - Large transcripts from a USER-CLICK origin bypass admission (never wait — a user
//     staring at a spinner should not be queued behind a background drain), but still
//     occupy a counted slot while running, so a live user-click large resume reduces the
//     room left for background large resumes.
//
// All effects are injected/pure: `admit()`/`release()` only touch this module's own
// `active`/`waiters` state — no fs, no timers, no session objects. The caller (server.js)
// is responsible for tracking whether a given resume actually holds a slot (`gated`) and
// calling release() exactly once when that resume's loading phase concludes (ready/
// blocked/exited) — see `_startDeferredRestoreSessionNow` + `_clearResumeLoading` in
// server.js for the two release points (success path + safety-net on pty exit).
function isLargeTranscript(transcriptBytes, thresholdBytes) {
  return Number(transcriptBytes || 0) > Math.max(0, Number(thresholdBytes) || 0);
}

// Pure decision (test seam): given the current active count, would this admission
// gate/queue/bypass? No promises, no mutation — used to unit-test the matrix of
// (origin x size x current load) without timing.
function decideAdmission({ active, limit, origin, transcriptBytes, thresholdBytes }) {
  const max = Math.max(1, Math.floor(Number(limit) || 1));
  const large = isLargeTranscript(transcriptBytes, thresholdBytes);
  if (!large) return { gated: false, bypassed: false, wouldQueue: false };
  const bypassed = origin === 'user-click';
  if (bypassed) return { gated: true, bypassed: true, wouldQueue: false };
  return { gated: true, bypassed: false, wouldQueue: Number(active || 0) >= max };
}

function createResumeStormBudget({ limit, thresholdBytes } = {}) {
  const max = Math.max(1, Math.floor(Number(limit) || 1));
  const threshold = Math.max(0, Number(thresholdBytes) || 0);
  let active = 0;
  let nextTicketId = 1;
  const waiters = [];
  const activeTickets = new Set();

  function notifyPosition(waiter, position) {
    const nextPosition = Math.max(0, Number(position) || 0);
    if (waiter.ticket.position === nextPosition) return;
    waiter.ticket.position = nextPosition;
    try { waiter.onPosition?.(nextPosition); } catch {}
  }

  function notifyQueuePositions() {
    for (let i = 0; i < waiters.length; i++) notifyPosition(waiters[i], i + 1);
  }

  function resultFor(ticket, options = {}) {
    return {
      admitted: true,
      queued: options.queued === true,
      gated: ticket.gated,
      bypassed: options.bypassed === true,
      promoted: options.promoted === true,
      ticket,
    };
  }

  function promiseWithTicket(ticket, executor) {
    const promise = new Promise(executor);
    Object.defineProperty(promise, 'ticket', {
      configurable: false,
      enumerable: true,
      value: ticket,
      writable: false,
    });
    return promise;
  }

  function activate(waiter, options = {}) {
    const { ticket } = waiter;
    ticket.state = 'active';
    notifyPosition(waiter, 0);
    activeTickets.add(ticket);
    active++;
    waiter.resolve(resultFor(ticket, options));
  }

  function drain() {
    while (active < max && waiters.length) {
      const next = waiters.shift();
      activate(next, { queued: true });
    }
    notifyQueuePositions();
  }

  // Resolves once a slot is held. Small transcripts (`gated: false`) never touch `active`
  // and need no release. Large-transcript resumes (`gated: true`, either bypassed or
  // admitted-through-the-queue) DO increment `active` and must be released exactly once,
  // when that resume's loading phase concludes — callers should key their release
  // bookkeeping off `result.gated`, never call release() unconditionally.
  function admit({ origin, transcriptBytes, onPosition } = {}) {
    const decision = decideAdmission({ active, limit: max, origin, transcriptBytes, thresholdBytes: threshold });
    const ticket = {
      id: nextTicketId++,
      origin: String(origin || ''),
      gated: decision.gated,
      state: decision.gated ? 'pending' : 'ungated',
      position: 0,
      createdAt: Date.now(),
    };
    if (!decision.gated) {
      return promiseWithTicket(ticket, (resolve) => {
        resolve(resultFor(ticket));
      });
    }
    if (decision.bypassed) {
      return promiseWithTicket(ticket, (resolve) => {
        activate({ ticket, resolve, onPosition }, { bypassed: true });
      });
    }
    if (active < max) {
      return promiseWithTicket(ticket, (resolve) => {
        activate({ ticket, resolve, onPosition });
      });
    }
    return promiseWithTicket(ticket, (resolve) => {
      ticket.state = 'queued';
      waiters.push({ ticket, resolve, onPosition });
      notifyQueuePositions();
    });
  }

  // Promote a queued background ticket using the same deliberate over-limit slot
  // a fresh user-click admission receives. Resolving the original promise preserves
  // single-flight ownership at the caller while removing priority inversion.
  function promote(ticket) {
    if (!ticket || ticket.state !== 'queued') {
      return { promoted: false, position: Number(ticket?.position || 0) };
    }
    const index = waiters.findIndex((waiter) => waiter.ticket === ticket);
    if (index < 0) return { promoted: false, position: 0 };
    const [waiter] = waiters.splice(index, 1);
    const position = index + 1;
    ticket.origin = 'user-click';
    activate(waiter, { queued: true, bypassed: true, promoted: true });
    notifyQueuePositions();
    return {
      promoted: true,
      position,
      waitedMs: Math.max(0, Date.now() - ticket.createdAt),
      ticket,
    };
  }

  // Ticket-aware release is idempotent and exact. Refusing an omitted ticket is
  // deliberate: one resume must never release a different holder's slot.
  function release(ticket) {
    if (!ticket || ticket.state !== 'active' || !activeTickets.has(ticket)) return false;
    activeTickets.delete(ticket);
    ticket.state = 'released';
    ticket.position = 0;
    active = Math.max(0, active - 1);
    drain();
    return true;
  }

  return {
    admit,
    promote,
    release,
    isLargeTranscript: (bytes) => isLargeTranscript(bytes, threshold),
    get limit() { return max; },
    get thresholdBytes() { return threshold; },
    get active() { return active; },
    get pending() { return waiters.length; },
  };
}

// ============================================================================================
// Rung: resume-drain-gate — pause the post-restore background drain while an
// interactive (user-click) session activation is in flight.
// ============================================================================================
//
// Deliberately a bare module-level counter, not a per-session registry or anything
// drain-aware — the activation entry/exit points just bump it. This keeps the coupling
// surface with the other agent's user-click/background origin tagging tiny: whenever
// that lands, it can call noteInteractiveActivationStart/End directly from its own
// call sites instead of (or in addition to) the neutral one wired in server.js, and
// nothing here needs to change.
let _activeInteractiveActivations = 0;

function noteInteractiveActivationStart() {
  _activeInteractiveActivations++;
  return _activeInteractiveActivations;
}

function noteInteractiveActivationEnd() {
  _activeInteractiveActivations = Math.max(0, _activeInteractiveActivations - 1);
  return _activeInteractiveActivations;
}

function activeInteractiveActivationCount() {
  return _activeInteractiveActivations;
}

// Pure predicate (test seam): should the background drain pause given this many
// in-flight interactive activations? Kept separate from the counter so a test can drive
// the decision with an explicit count instead of reaching into module state.
function shouldPauseDrainForInteractiveActivation(activeCount) {
  return Number(activeCount || 0) > 0;
}

function hasActiveInteractiveActivation() {
  return shouldPauseDrainForInteractiveActivation(_activeInteractiveActivations);
}

function _resetForTest() {
  _activeInteractiveActivations = 0;
}

// ============================================================================================
// Rung: resume-drain-diet — eligibility for the post-restore background drain.
// ============================================================================================

function _drainDietFiniteNonNegative(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function resumeDrainDietDecision(options = {}) {
  const idleMs = _drainDietFiniteNonNegative(options.idleMs);
  const bytes = _drainDietFiniteNonNegative(options.bytes);
  const maxIdleMs = _drainDietFiniteNonNegative(options.maxIdleMs, 24 * 60 * 60 * 1000);
  const maxBytes = _drainDietFiniteNonNegative(options.maxBytes, 1024 * 1024 * 1024);
  const base = {
    eligible: true,
    reason: '',
    idleHours: Math.round((idleMs / (60 * 60 * 1000)) * 10) / 10,
    bytes,
  };
  if (options.enabled === false || options.isMru === true) return base;
  if (options.idleKnown !== false && maxIdleMs > 0 && idleMs > maxIdleMs) {
    return { ...base, eligible: false, reason: 'idle' };
  }
  if (options.bytesKnown !== false && maxBytes > 0 && bytes > maxBytes) {
    return { ...base, eligible: false, reason: 'transcript-size' };
  }
  return base;
}

// ============================================================================================
// Rung: resume-hard-ceiling
// ============================================================================================
//
// A session can paint its TUI quickly and then run far past the existing 10-minute safety
// ceiling before exiting code 0, never usable.
//
// ROOT CAUSE: the existing ceiling is not broken, it is deliberately mark-only.
// (server.js ~40506-40509, lib/resume-attempt-state.js shouldKillOnWatchdog) changed the
// quiet/safety deadlines so that once a resuming PTY has produced ANY output byte
// (attempt.outputBytes > 0 — true for essentially every resume that ever paints a TUI), a
// deadline firing no longer terminates the attempt: it downgrades to a
// `stalled` mark (lib/resume-attempt-state.js stalledMark(), ~line 273) and RE-ARMS the same
// deadlines (`arm_loading_deadlines` effect -> resume-session-coordinator.js armLoadingDeadlines())
// instead of killing the PTY. `RESUME_WATCHDOG_KILL_ENABLED` (server.js:40509,
// CTM_RESUME_WATCHDOG_KILL) restores the old unconditional-kill behavior but defaults OFF. So the
// "10-minute ceiling" behaves exactly as designed for a byte-producing resume: it marks the attempt
// `slow` over and over, forever, with no terminal outcome, until the PTY itself happened to exit.
//
// FIX: a second, INDEPENDENT ceiling that cannot be marked, re-armed, or starved by PTY output,
// because it never reads output/byte state at all - only wall-clock elapsed time since the
// activation anchor already seeds (`_wakePhases.activationRequestedAt`, server.js:42838 /
// 62569). This module is the pure decision; server.js owns the timer and the termination side
// effects. Expiry admits input with an explicit degraded-readiness marker; it never kills the
// healthy PTY or discards the existing ordered input queue.

const DEFAULT_RESUME_HARD_CEILING_MS = 600_000; // 10 minutes — same nominal budget as the existing (mark-only) safety deadline.

function resumeHardCeilingEnabled(env = process.env) {
  // Default-ON in source. Only an explicit '0' disables it.
  return String(env.CTM_RESUME_HARD_CEILING || '') !== '0';
}

function resumeHardCeilingMs(env = process.env) {
  const n = Number(env.CTM_RESUME_HARD_CEILING_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_RESUME_HARD_CEILING_MS;
}

// Pure, side-effect-free decision. Deliberately takes NO output/byte/lastOutputAt/generation-mark
// signal as input — that is the exact defect this ceiling exists to be immune to (see header). The
// only inputs are "is a resume attempt still active" and elapsed wall-clock time since the anchor.
//   { action: 'skip', remainingMs: 0 }   not an active resume attempt — nothing to arm
//   { action: 'arm',  remainingMs: <ms> } (re)schedule a timer for the remainder — see below
//
// This function returns only 'arm'/'skip'. A third action,
// { action: 'fire', remainingMs: 0 }, returned whenever the budget was already exhausted at decision
// time, was silently dropped: the single caller (server.js `_armResumeHardCeiling`) only ever
// handles `action === 'arm'` — `if (decision.action !== 'arm') return;` — so a 'fire' response produced
// no timer and no _fireResumeHardCeiling call, ever, for that generation: a session could run past its
// budget with no resume_ceiling_exceeded outcome while other sessions correctly hit it, showing the
// mechanism works only when `_armResumeHardCeiling` is called BEFORE the budget elapses. A late
// (re-)arm call — e.g. a retry/generation bump whose `begin`
// only runs after the original activation's budget has already run out — is exactly the case that
// computed 'fire' and got dropped.
//
// Fix, scoped to this file only: fold the exhausted case into
// 'arm' with remainingMs: 0. The existing (unedited) caller already does
// `setTimeout(() => _fireResumeHardCeiling(...), decision.remainingMs)` for every 'arm' decision,
// and 0ms is a valid, immediate-next-tick delay — so a late arm now still schedules the fire
// instead of being silently ignored. No other code in this repo reads `action === 'fire'` (grepped
// against lib, server.js, tests/) so this does not orphan a second consumer.
function resumeHardCeilingDecision({
  active = false,
  activationRequestedAt = 0,
  now = 0,
  ceilingMs = DEFAULT_RESUME_HARD_CEILING_MS,
} = {}) {
  if (!active) return { action: 'skip', remainingMs: 0 };
  const budget = Number(ceilingMs) > 0 ? Number(ceilingMs) : DEFAULT_RESUME_HARD_CEILING_MS;
  const anchor = Number(activationRequestedAt) || 0;
  // No anchor yet — fail safe by
  // arming the full budget rather than firing immediately on bad data.
  if (anchor <= 0) return { action: 'arm', remainingMs: budget };
  const elapsed = Math.max(0, (Number(now) || 0) - anchor);
  if (elapsed >= budget) return { action: 'arm', remainingMs: 0 };
  return { action: 'arm', remainingMs: budget - elapsed };
}

// ============================================================================================
// Rung: resume-exit-policy
// ============================================================================================

const RESUME_FAILURE_EXIT = 'resume-failure';

function markResumeFailureExit(session, info = {}) {
  if (!session) return null;
  const disposition = {
    kind: RESUME_FAILURE_EXIT,
    preserveStartupTask: true,
    code: String(info.code || 'resume_failed'),
    source: String(info.source || info.code || 'resume-failure'),
    markedAt: Number(info.markedAt) || Date.now(),
  };
  session._resumeAttemptFailed = true;
  session._exitDisposition = disposition;
  return disposition;
}

function clearResumeFailureExit(session) {
  if (!session) return;
  session._resumeAttemptFailed = false;
  if (session._exitDisposition?.kind === RESUME_FAILURE_EXIT) {
    session._exitDisposition = null;
  }
}

function resumeExitContext(session) {
  const disposition = session?._exitDisposition;
  const explicitlyFailed = disposition?.kind === RESUME_FAILURE_EXIT;
  const failedBeforeReady = explicitlyFailed
    || session?._resumeAttemptFailed === true
    || session?._resumeLoading === true;
  return {
    failedBeforeReady,
    preserveStartupTask: failedBeforeReady && disposition?.preserveStartupTask !== false,
    code: explicitlyFailed ? String(disposition.code || '') : '',
    source: explicitlyFailed ? String(disposition.source || '') : '',
  };
}

function sessionExitPersistenceDecision({
  intentionalKill = false, exitCode = 0, signal = 0, isResumable = false, resumeContext = {}, exitSource = '', deferOnAbnormalExit = true, hostClosed = false, agentType = '',
} = {}) {
  if (intentionalKill) return { action: 'retire', reason: 'intentional-close' }; if (hostClosed === true && agentType === 'shell') return { action: 'defer', reason: 'shell-host-lost' }; if (!deferOnAbnormalExit) return { action: 'retire', reason: 'worker-exit' };
  if (resumeContext.failedBeforeReady && resumeContext.preserveStartupTask !== false) {
    return { action: 'defer', reason: 'resume-failure' };
  }
  // A handed-off PTY reports every exit as eof with a null code: unknown, so never a clean exit.
  if (exitSource === 'eof' && exitCode == null && isResumable) return { action: 'defer', reason: 'unknown-exit' };
  if (agentType === 'shell' && isAbnormalExit({ exitCode }) && !isAbnormalExit({ exitCode: 0, signal })) return { action: 'defer', reason: 'shell-exit' }; // a shell's own non-zero, no-signal exit is NOT crash evidence -- defer with no block, never retire; exit 0 still retires below, a signal keeps resumable-crash
  if (isResumable && isAbnormalExit({ exitCode, signal })) return { action: 'defer', reason: 'resumable-crash' }; // the one verdict, never a local spelling of it
  return { action: 'retire', reason: 'clean-exit' };
}

// ============================================================================================
// Rung: restore-storm — decision logic for the post-restore read-pool stampede.
// ============================================================================================
//
// Used by server.js to (A) keep the generous off-thread read timeout active through the
// restore window AND a grace period after it, so cold reads finish ON the pool instead of
// bailing to a main-thread compute; and (B) when an off-thread read still fails during the
// storm (pool wedged → breaker open, or even the long timeout exceeded), serve a degraded
// value instead of freezing the event loop with a synchronous main-thread build.

// True for the whole storm window: while the restore loop runs, plus a grace period after
// it completes. The grace covers the SECOND stampede — the post-restore broadcast +
// auto-resume + every UI tab cold-loading at once — which lands just after the loop clears
// _restoreInProgress, exactly when the protection used to switch off.
function inRestoreStorm({ restoreInProgress, restoreCompletedAt, now, graceMs }) {
  if (restoreInProgress) return true;
  if (!(restoreCompletedAt > 0)) return false;
  return (now - restoreCompletedAt) < graceMs;
}

// Decide what an off-thread read's onFail serves when the pool didn't answer:
//   * a last-good cached value, if present — always preferred, never stale-blocks;
//   * during the storm with no cache — the degraded value (e.g. [] / empty), so the heavy
//     compute NEVER runs on the main loop (the freeze we're eliminating);
//   * only when calm AND cold — build once on the main thread, so a normal cold cache miss
//     still returns an immediate, correct result (boot/first-load recovers without a retry).
function offthreadFallback({ inStorm, hasCached, cached, mainCompute, stormEmpty }) {
  if (hasCached) return cached;
  if (inStorm) return stormEmpty;
  return mainCompute();
}

function _restoreStormPositiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function _restoreStormDelayMaxFromStats(stats) {
  if (!stats || typeof stats !== 'object') return 0;
  if (Number.isFinite(Number(stats.maxMs))) return Number(stats.maxMs);
  if (stats.delay && Number.isFinite(Number(stats.delay.maxMs))) return Number(stats.delay.maxMs);
  return 0;
}

function createRestoreAdmissionController(options = {}) {
  const env = options.env || process.env;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const tierBSettleMs = _restoreStormPositiveNumber(
    options.tierBSettleMs ?? env.CTM_RESTORE_TIER_B_SETTLE_MS,
    10 * 1000,
  );
  const delayWindowMs = _restoreStormPositiveNumber(
    options.delayWindowMs ?? env.CTM_RESTORE_TIER_B_DELAY_WINDOW_MS,
    10 * 1000,
  );
  const delayMaxMs = _restoreStormPositiveNumber(
    options.delayMaxMs ?? env.CTM_RESTORE_TIER_B_DELAY_MAX_MS,
    200,
  );
  const maxEvents = Math.max(5, Math.trunc(Number(options.maxEvents || 50)) || 50);
  const samples = [];
  const events = [];
  let tierAActive = false;
  let tierAStartedAt = 0;
  let tierADrainedAt = 0;
  let lastDecision = null;
  let delayMonitor = options.delayMonitor || null;

  if (!delayMonitor && options.monitor !== false) {
    try {
      delayMonitor = monitorEventLoopDelay({
        resolution: Math.max(10, Math.trunc(Number(options.resolutionMs || env.CTM_RESTORE_TIER_B_DELAY_RESOLUTION_MS || 20))),
      });
      delayMonitor.enable();
    } catch {
      delayMonitor = null;
    }
  }

  function _event(type, reason) {
    events.push({ type, reason: String(reason || ''), at: now() });
    while (events.length > maxEvents) events.shift();
  }

  function _trimSamples(at) {
    const cutoff = at - delayWindowMs;
    while (samples.length && samples[0].at < cutoff) samples.shift();
  }

  function sampleLoopDelay() {
    const at = now();
    let maxMs = 0;
    if (typeof options.getDelayMaxMs === 'function') {
      maxMs = Number(options.getDelayMaxMs()) || 0;
    } else if (typeof options.getEventLoopStats === 'function') {
      maxMs = _restoreStormDelayMaxFromStats(options.getEventLoopStats()) || 0;
    } else if (delayMonitor) {
      maxMs = Number(delayMonitor.max || 0) / 1e6;
      if (typeof delayMonitor.reset === 'function') delayMonitor.reset();
    }
    samples.push({ at, maxMs: Math.max(0, maxMs) });
    _trimSamples(at);
    return samples[samples.length - 1];
  }

  function loopDelayMax() {
    const at = now();
    _trimSamples(at);
    let maxMs = 0;
    for (const sample of samples) {
      if (sample.maxMs > maxMs) maxMs = sample.maxMs;
    }
    return maxMs;
  }

  function markTierAActive(reason = 'restore-start') {
    tierAActive = true;
    tierAStartedAt = now();
    tierADrainedAt = 0;
    samples.length = 0;
    _event('tier-a-active', reason);
  }

  function markTierADrained(reason = 'restore-drained') {
    tierAActive = false;
    tierADrainedAt = now();
    samples.length = 0;
    _event('tier-a-drained', reason);
  }

  function canAdmitTierB() {
    const at = now();
    if (sampleLoopDelay) sampleLoopDelay();
    let decision;
    if (tierAActive) {
      decision = { allowed: false, reason: 'tier_a_active' };
    } else if (!(tierADrainedAt > 0)) {
      decision = { allowed: false, reason: 'tier_a_not_drained' };
    } else if (at - tierADrainedAt < tierBSettleMs) {
      decision = {
        allowed: false,
        reason: 'tier_b_settle',
        retryAfterMs: Math.max(0, Math.ceil(tierBSettleMs - (at - tierADrainedAt))),
      };
    } else {
      const maxMs = loopDelayMax();
      decision = maxMs < delayMaxMs
        ? { allowed: true, reason: 'admitted', loopDelayMaxMs: maxMs }
        : { allowed: false, reason: 'loop_delay', loopDelayMaxMs: maxMs, thresholdMs: delayMaxMs };
    }
    lastDecision = { ...decision, at };
    return lastDecision;
  }

  function snapshot() {
    const at = now();
    _trimSamples(at);
    return {
      tierAActive,
      tierAStartedAt,
      tierADrainedAt,
      tierBSettleMs,
      delayWindowMs,
      delayMaxMs,
      loopDelayMaxMs: loopDelayMax(),
      sampleCount: samples.length,
      lastDecision,
      events: events.slice(),
    };
  }

  function close() {
    try {
      if (delayMonitor && typeof delayMonitor.disable === 'function') delayMonitor.disable();
    } catch {}
  }

  return {
    markTierAActive,
    markTierADrained,
    sampleLoopDelay,
    canAdmitTierB,
    snapshot,
    close,
  };
}

// ============================================================================================
// Rung: restore-backoff — per-session restore circuit-breaker.
// ============================================================================================
//
// The backoff MATH below (`min(maxCooldownMs, baseCooldownMs * 2^(n-1))`) delegates to
// lib/kernel/retry-policy's delayForAttempt() instead of a hand-rolled copy of the identical
// exponential formula, so this module and the kernel primitive can't drift apart. jitter is
// explicitly 0 -- this circuit breaker's cooldown must stay a deterministic function of attempt
// count (tests and callers pin exact `nextAllowedAt` values), not randomized.
//
// A deferred session whose restore keeps failing or re-deferring — e.g. a multi-GB Codex
// rollout whose handleCreate blocks the loop on cold storage and never settles into a
// stable live session — would otherwise be re-spawned on EVERY re-attach. The only existing
// guard (`_restoreStarting`) blocks CONCURRENT starts, not REPEATED ones, so one unavoidably
// slow restore becomes many, and each freezes everyone's typing.
//
// This caps the retry cadence per session id:
//   - an exponential cooldown between attempts. State is keyed by id (NOT by the session
//     object), so it survives the placeholder being recreated on re-defer.
//   - after `maxAutoAttempts` attempts that never proved stable, BACKGROUND auto-resume stops
//     retrying entirely — only an explicit user activation (tab click / keystroke) forces
//     through, and even then it is still rate-limited by the cooldown.
//
// `recordSuccess(id)` is called by the caller only once a restore proves STABLE (the session
// stayed live for the caller's stability window). A giant session that goes live then exits
// before then never clears its count, so its cooldown keeps growing and the loop is broken.
// There is deliberately NO clear-on-exit hook: clearing on pty exit would reset the very loop
// we are trying to break. Entries are LRU-bounded so a long-lived server never leaks the map.
//
// Pure + injectable clock (now is passed into each method) to match lib/readpool-breaker.js.
function createRestoreBackoff({
  baseCooldownMs = 1500,
  maxCooldownMs = 30000,
  maxAutoAttempts = 4,
  maxEntries = 512,
} = {}) {
  const _base = Math.max(0, Number(baseCooldownMs) || 0);
  const _max = Math.max(_base, Number(maxCooldownMs) || 0);
  const _ceiling = Math.max(1, Number(maxAutoAttempts) || 1);
  const _cap = Math.max(1, Number(maxEntries) || 1);
  const _backoffPolicy = createRetryPolicy({ baseMs: _base, maxMs: _max, jitter: 0 });
  const state = new Map(); // id -> { count, lastAt, nextAllowedAt }  (Map order == LRU)

  function _evictIfNeeded() {
    let overflow = state.size - _cap;
    if (overflow <= 0) return;
    for (const k of state.keys()) {
      state.delete(k);
      if (--overflow <= 0) break;
    }
  }

  // Decide whether a restore attempt may proceed at `now`.
  //   userInitiated: explicit activation (tab click / keystroke). Allowed PAST the
  //   auto-attempt ceiling, but still subject to the cooldown.
  // Returns { allow, reason, retryAfterMs }.
  function shouldAttempt(id, now, { userInitiated = false } = {}) {
    const s = state.get(String(id));
    if (!s) return { allow: true, reason: 'first', retryAfterMs: 0 };
    const t = Number(now) || 0;
    if (t < s.nextAllowedAt) return { allow: false, reason: 'cooldown', retryAfterMs: s.nextAllowedAt - t };
    if (!userInitiated && s.count >= _ceiling) return { allow: false, reason: 'auto-ceiling', retryAfterMs: _max };
    return { allow: true, reason: s.count ? 'retry' : 'first', retryAfterMs: 0 };
  }

  // Record that an attempt is STARTING; arms the cooldown for the next one.
  function recordAttempt(id, now) {
    const key = String(id);
    const prev = state.get(key);
    const count = (prev ? prev.count : 0) + 1;
    if (prev) state.delete(key); // re-insert to keep MRU ordering for eviction
    const lastAt = Number(now) || 0;
    const backoff = _backoffPolicy.delayForAttempt(count);
    // the hand-rolled `Math.min(_max, _base * 2^(n-1))` this replaced could never produce
    // a negative or non-finite cooldown (Math.pow of a non-negative exponent, Math.min against a
    // finite _max); this invariant expresses that same guarantee against the new shared
    // implementation so a future kernel change can't silently corrupt every caller's cooldown.
    invariant(Number.isFinite(backoff) && backoff >= 0, 'restore-backoff: computed cooldown must be finite and non-negative', { count, backoff });
    state.set(key, { count, lastAt, nextAllowedAt: lastAt + backoff });
    _evictIfNeeded();
    return count;
  }

  function recordSuccess(id) { state.delete(String(id)); }
  function clear(id) { state.delete(String(id)); }
  function size() { return state.size; }
  function peek(id) { const s = state.get(String(id)); return s ? { ...s } : null; }

  return { shouldAttempt, recordAttempt, recordSuccess, clear, size, peek };
}

// ============================================================================================
// Rung: restore-policy
// ============================================================================================

// `aliveHostIndex` is a Map<sessionId, {record}> built by the boot reconcile pass (server.js) from the
// host registry + one dial per host -- a session id present there has a live, compatible host still
// running its PTY, so restore reattaches instead of spawning `claude --resume`. Checked FIRST.
// `primary` (default true): interrupted => 'eager' is primary-only; a dev instance on a COPY of the primary's DB must not resume its in-flight turns (two CLIs, one transcript).
function classifyStartupTaskRestore(task, restoredOrdinal, fastSessionCount, aliveHostIndex, { primary = true } = {}) {
  const sessionId = task && (task.session_id || task.sessionId);
  if (
    aliveHostIndex
    && sessionId
    && typeof aliveHostIndex.has === 'function'
    && aliveHostIndex.has(sessionId)
  ) {
    return 'adopt';
  }
  if (task?.type === 'memda') return 'eager'; if (task?.type === 'dsh') return 'defer'; // dsh NEVER spawns at boot -- it is a childless deferred placeholder, started on attach/input by lib/session-create/dsh-session.js's restoreDshSession.
  if (primary && task?._restoreInterruption?.interrupted) return 'eager'; // Resume an interrupted turn now
  const ordinal = Number(restoredOrdinal) || 0;
  const fastCount = Number(fastSessionCount) || 0;
  if (ordinal <= fastCount) return 'eager';
  return 'defer';
}

// Kept exported and working unchanged: delegates to classifyStartupTaskRestore
// with no aliveHostIndex (every existing call site), so its boolean result is
// byte-identical to before -- 'adopt' can never be reached without an
// aliveHostIndex, so the only two outcomes it can ever see are 'eager' (false)
// and 'defer' (true), exactly like the original two-armed logic.
function shouldDeferStartupTaskRestore(task, restoredOrdinal, fastSessionCount) {
  return classifyStartupTaskRestore(task, restoredOrdinal, fastSessionCount, null) === 'defer';
}

// ============================================================================================
// Rung: restore-auto-resume-policy
// ============================================================================================

const OFF_VALUES = new Set(['0', 'false', 'off', 'no', 'none', 'lazy', 'disabled']);
const ALL_VALUES = new Set(['1', 'true', 'on', 'yes', 'all', 'legacy']);
const PRIORITY_VALUES = new Set(['active', 'priority', 'visible', 'focused', 'bounded']);

function parsePositiveLimit(value, fallback, max = Infinity) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(max, Math.floor(n)));
}

function resolveAutoResumeDeferredPolicy(env = process.env) {
  const raw = env.CTM_AUTO_RESUME_DEFERRED;
  const mode = String(raw == null ? 'active' : raw).trim().toLowerCase();

  if (OFF_VALUES.has(mode)) {
    return { enabled: false, mode: 'off', limit: 0, legacyAll: false };
  }

  if (ALL_VALUES.has(mode)) {
    return { enabled: true, mode: 'all', limit: Infinity, legacyAll: true };
  }

  if (/^\d+$/.test(mode)) {
    const limit = parsePositiveLimit(mode, 1, 1000);
    return { enabled: limit > 0, mode: limit > 0 ? 'priority' : 'off', limit, legacyAll: false };
  }

  if (PRIORITY_VALUES.has(mode) || !mode) {
    // Default to the highest-priority deferred tab. Hidden sessions remain lazy and
    // resume on activation/input; operators can still opt into a wider numeric limit
    // or the explicit all mode.
    const limit = parsePositiveLimit(env.CTM_AUTO_RESUME_DEFERRED_LIMIT, 1, 1000);
    return { enabled: limit > 0, mode: limit > 0 ? 'priority' : 'off', limit, legacyAll: false };
  }

  // Unknown values fail soft to the bounded default instead of waking every hidden PTY.
  const limit = parsePositiveLimit(env.CTM_AUTO_RESUME_DEFERRED_LIMIT, 1, 1000);
  return { enabled: limit > 0, mode: limit > 0 ? 'priority' : 'off', limit, legacyAll: false, unknown: mode };
}

// Extracted from selectAutoResumeDeferredIds so the
// warm-drain budget walk (resolveAutoResumePolicy below) can reuse the SAME
// most-recent-first ordering instead of re-sorting differently: priority ids (the
// activation-first / recency ordering server.js's _restoreTaskPriorityIds already
// computes) sort first, ties break on original (restore) order.
function orderAutoResumeDeferredIds(deferredIds, priorityIds) {
  const ids = Array.isArray(deferredIds) ? deferredIds.filter(Boolean).map(String) : [];
  const priority = new Map();
  (Array.isArray(priorityIds) ? priorityIds : []).forEach((id, index) => {
    const key = String(id || '');
    if (key && !priority.has(key)) priority.set(key, index);
  });
  const originalIndex = new Map();
  ids.forEach((id, index) => originalIndex.set(id, index));
  return ids
    .slice()
    .sort((a, b) => {
      const ai = priority.has(a) ? priority.get(a) : Number.MAX_SAFE_INTEGER;
      const bi = priority.has(b) ? priority.get(b) : Number.MAX_SAFE_INTEGER;
      if (ai !== bi) return ai - bi;
      return (originalIndex.get(a) || 0) - (originalIndex.get(b) || 0);
    });
}

function selectAutoResumeDeferredIds(deferredIds, priorityIds, policy) {
  const ids = Array.isArray(deferredIds) ? deferredIds.filter(Boolean).map(String) : [];
  // The ONE escape from the
  // boot cap, used by the explicit "Resume N sessions" control (POST /api/sessions/resume-deferred).
  // `all` is read ONLY when present; with it absent every arm below is byte-identical to before.
  const all = !!(policy && policy.all === true);
  if (!ids.length) return [];
  if (!all && (!policy || !policy.enabled || policy.limit <= 0)) return [];
  const ordered = orderAutoResumeDeferredIds(ids, priorityIds);
  if (all || !Number.isFinite(policy.limit)) return ordered;
  return ordered.slice(0, Math.max(0, Math.floor(policy.limit)));
}

// The boot restore selector's cap as ONE object, so the adopted-host-death
// drain reuses the exact boot policy instead of inventing a second one. Same CTM_AUTO_RESUME_DEFERRED
// semantics resolveAutoResumeDeferredPolicy already applies at boot (mode 'off' ⇒ nothing drains).
function bootAutoResumePolicy(env = process.env) {
  return resolveAutoResumeDeferredPolicy(env);
}

// Explicit all/wide numeric
// drains can still admit many eligible sessions, most-recent-first, so a single drain can
// admit far more than the host can hold at once. resolveAutoResumePolicy therefore adds a
// footprint budget and host-pressure gate after the mode/limit policy above.
//
// Per-session phys_footprint varies widely by agent, so a candidate with no persisted footprint
// projects at this default so an unknown-cost session cannot dodge the budget by
// looking free.
const DEFAULT_SESSION_FOOTPRINT_MB = 400;

let _warnedNoHostSample = false;

function _envNumber(value, fallback) {
  if (value == null || String(value).trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// candidates: [{ id, lastActiveAt, lastFootprintMB }] already ordered most-recent-first
// (orderAutoResumeDeferredIds above -- do not re-sort here). Returns
// { enabled, mode, limit, budgetMB, selected: [id], skipped: [{ id, reason }] } where
// reason is 'pressure' | 'budget' | 'limit'.
function resolveAutoResumePolicy(env = process.env, { hostFreeMB = null, hostInactiveMB = null, pressure = 'normal', candidates = [] } = {}) {
  const deferredPolicy = resolveAutoResumeDeferredPolicy(env);
  const list = Array.isArray(candidates) ? candidates : [];

  // CTM_WARM_DRAIN_BUDGET !== '0' gates the budget TERM ONLY -- mode/limit semantics
  // (resolveAutoResumeDeferredPolicy) are unchanged either way, including mode 'off'.
  const budgetGateEnabled = String(env.CTM_WARM_DRAIN_BUDGET) !== '0';
  let budgetMB = Infinity;
  if (budgetGateEnabled) {
    const envBudgetMB = _envNumber(env.CTM_WARM_DRAIN_BUDGET_MB, Infinity);
    const hostKnown = Number.isFinite(hostFreeMB) && Number.isFinite(hostInactiveMB);
    if (hostKnown) {
      budgetMB = Math.min(envBudgetMB, Math.floor(0.25 * (hostFreeMB + hostInactiveMB)));
    } else if (!_warnedNoHostSample) {
      _warnedNoHostSample = true;
      // eslint-disable-next-line no-console
      console.log('[restore] warm-drain budget unavailable (no host sample) — draining by limit only');
    }
  }

  const result = {
    enabled: deferredPolicy.enabled,
    mode: deferredPolicy.mode,
    limit: deferredPolicy.limit,
    budgetMB,
    selected: [],
    skipped: [],
  };
  if (!deferredPolicy.enabled || !list.length) return result;

  if (pressure != null && pressure !== 'normal') {
    result.skipped = list.map((c) => ({ id: String(c.id), reason: 'pressure' }));
    return result;
  }

  const limit = deferredPolicy.limit;
  let projectedSum = 0;
  for (const candidate of list) {
    const id = String(candidate?.id ?? '');
    if (!id) continue;
    if (result.selected.length >= limit) {
      result.skipped.push({ id, reason: 'limit' });
      continue;
    }
    const rawFootprint = Number(candidate?.lastFootprintMB);
    const projected = Number.isFinite(rawFootprint) && rawFootprint > 0 ? rawFootprint : DEFAULT_SESSION_FOOTPRINT_MB;
    if (projectedSum + projected <= budgetMB) {
      result.selected.push(id);
      projectedSum += projected;
    } else {
      // Continue the walk (don't break): a smaller LATER candidate may still fit even
      // though this one didn't.
      result.skipped.push({ id, reason: 'budget' });
    }
  }
  return result;
}

// ============================================================================================
// Policy object — rungs of one resume-admission policy, plus flat re-exports so existing
// server.js call sites (and every absorbed module's dedicated test file) keep working unchanged.
// ============================================================================================

const resumeAdmission = {
  stormBudget: { createResumeStormBudget, decideAdmission, isLargeTranscript },
  drainGate: {
    noteInteractiveActivationStart,
    noteInteractiveActivationEnd,
    activeInteractiveActivationCount,
    hasActiveInteractiveActivation,
    shouldPauseDrainForInteractiveActivation,
    _resetForTest,
  },
  drainDiet: { resumeDrainDietDecision },
  hardCeiling: {
    DEFAULT_RESUME_HARD_CEILING_MS,
    resumeHardCeilingEnabled,
    resumeHardCeilingMs,
    resumeHardCeilingDecision,
  },
  exitPolicy: {
    clearResumeFailureExit,
    markResumeFailureExit,
    resumeExitContext,
    sessionExitPersistenceDecision,
  },
  restoreStorm: { inRestoreStorm, offthreadFallback, createRestoreAdmissionController },
  restoreBackoff: { createRestoreBackoff },
  restorePolicy: { shouldDeferStartupTaskRestore, classifyStartupTaskRestore },
  autoResumePolicy: {
    resolveAutoResumeDeferredPolicy,
    selectAutoResumeDeferredIds,
    orderAutoResumeDeferredIds,
    resolveAutoResumePolicy,
    bootAutoResumePolicy,
    DEFAULT_SESSION_FOOTPRINT_MB,
  },
};

module.exports = {
  resumeAdmission,
  // flat re-exports — exact original names from the 9 absorbed modules, unchanged.
  createResumeStormBudget,
  decideAdmission,
  isLargeTranscript,
  noteInteractiveActivationStart,
  noteInteractiveActivationEnd,
  activeInteractiveActivationCount,
  hasActiveInteractiveActivation,
  shouldPauseDrainForInteractiveActivation,
  _resetForTest,
  resumeDrainDietDecision,
  DEFAULT_RESUME_HARD_CEILING_MS,
  resumeHardCeilingEnabled,
  resumeHardCeilingMs,
  resumeHardCeilingDecision,
  clearResumeFailureExit,
  markResumeFailureExit,
  resumeExitContext,
  sessionExitPersistenceDecision,
  isAbnormalExit,
  inRestoreStorm,
  offthreadFallback,
  createRestoreAdmissionController,
  createRestoreBackoff,
  shouldDeferStartupTaskRestore,
  classifyStartupTaskRestore,
  resolveAutoResumeDeferredPolicy,
  selectAutoResumeDeferredIds,
  orderAutoResumeDeferredIds,
  resolveAutoResumePolicy,
  bootAutoResumePolicy,
  DEFAULT_SESSION_FOOTPRINT_MB,
};
