'use strict';

// Cooperative scheduler for the db-owner worker. Long workloads run as a sequence of SHORT,
// resumable slices instead of one op that holds the single worker for tens of seconds. Each slice
// is one low-lane worker op; on `hasMore` the job re-wakes promptly. Because db-owner-task-queue
// dequeues the high lane first, keeping each slice short bounds checkpoint/telemetry latency.
// Pure: inject `scheduler` (lib/scheduler.js shape), `now`, `log` so it unit-tests in isolation.
//
// LOG SCHEMA (stable keys, key=value, greppable; tune thresholds/budgets from these later):
//   [coop] job=<name> sliceMs=<n> items=<n> hasMore=<bool> remaining=<n|?> cooldownMs=<n>   (gated: CTM_COOP_LOG=1)
//   [coop-watchdog] job=<name> sliceMs=<n> serviceMs=<n|unknown timedOut=1> queueMs=<n> ceilingMs=<n> action=<cooldown|probation|soft-quarantine> breaches=<n> retryInMs=<n>  (always)
//     sliceMs = wall time of the whole _drive slice (includes time the op waited in the worker queue);
//     serviceMs = time the worker actually spent on this op (ownerTiming), falling back to sliceMs when
//     the step returned no worker timing (e.g. a main-thread step). Breach tests use serviceMs so a job
//     is never charged for queue wait behind other jobs' ops.
//   [coop-import] sid=<8> msgs=<n> fileMB=<n.n> path=<inline|chunked|overcap> reason=<...>   (gated; emitted from api-prompts.js)
//   [coop-import] drain imported=<n> remaining=<n> ...   (always, low-frequency; emitted from server.js)

function createCoopScheduler({
  scheduler,
  now = () => Date.now(),
  log = console,
  onDegraded = () => {},
  maxBreaches = Math.max(1, Number(process.env.CTM_COOP_MAX_BREACHES || 5)),
  maxIdenticalFailures = Math.max(1, Number(process.env.CTM_COOP_IDENTICAL_FAILURE_QUARANTINE || 10)),
  // The cooldown/probation cycle above always expires
  // and retries — correct for a job that is merely SLOW, but a job that breaches the ceiling AND
  // makes zero net progress every single slice (conversation-import re-scanning a byte-complete
  // giant forever) would otherwise be re-driven every 8s in perpetuity. `res.items` is the cheap
  // progress signal every registered job's step already returns (it already drives
  // `productiveSteps` below) — reused here rather than adding a second bookkeeping contract.
  // Kill switch: CTM_COOP_PROGRESS_BREAKER=0 restores the pre-cutover infinite-retry behavior.
  progressBreakerEnabled = process.env.CTM_COOP_PROGRESS_BREAKER !== '0',
  breachBreakerN = Math.max(1, Number(process.env.CTM_COOP_BREACH_BREAKER_N || 8)),
  softQuarantineBaseMs = Math.max(1_000, Number(process.env.CTM_COOP_SOFT_QUARANTINE_BASE_MS || 2 * 60 * 1_000)),
  softQuarantineMaxMs = Math.max(1_000, Number(process.env.CTM_COOP_SOFT_QUARANTINE_MAX_MS || 60 * 60 * 1_000)),
  gateLogIntervalMs = Math.max(1_000, Number(process.env.CTM_COOP_GATE_LOG_INTERVAL_MS || 10 * 60 * 1_000)),
}) {
  const jobs = new Map(); // name -> { def, status }

  function register(def) {
    if (!def || !def.name || typeof def.step !== 'function' || !def.intervalMs) {
      throw new Error('coop job requires name, step, intervalMs');
    }
    const d = {
      // Numeric priority for the OUTER scheduler (lib/scheduler.js sorts numerically; 9 = background/low band;
      // legacy jobs use 5-8). The WORKER two-lane 'low' lane is a separate concept set at op-dispatch time
      // in server.js, not here.
      priority: 9,
      pool: 'io',
      sliceBudgetMs: 250,
      hardCeilingMs: 5000,
      startDelayMs: 0,
      startGate: null,
      ...def,
    };
    const status = {
      name: d.name, steps: 0, lastSliceMs: 0, remaining: null,
      quarantined: false, errorCount: 0, lastError: null, backoffUntil: 0,
      cooldownUntil: 0, probationUntil: 0, ceilingBreaches: 0, lastReason: null,
      // Slice wall time is split into the time the op
      // actually ran (`lastServiceMs`, from `res.ownerTiming`) and the time it queued behind other
      // jobs' ops (`lastQueueMs`); `maxQueueMs` is the high-water mark, for diagnosing wall-clock
      // breaches that were really queue wait. Breach decisions use serviceMs (falls back to sliceMs).
      lastServiceMs: 0, lastQueueMs: 0, maxQueueMs: 0,
      lastResult: null, lastAttribution: null,
      // The breach-without-progress circuit breaker — distinct from `quarantined` (exception-only,
      // sticky, manual-release) and `probationUntil` (recoverable, always retries). `softQuarantineUntil`
      // is a long, exponentially-growing backoff entered only when the job breaches the ceiling AND
      // makes zero progress `breachBreakerN` times in a row; any productive slice clears the streak.
      consecutiveBreachesWithoutProgress: 0, softQuarantineUntil: 0, softQuarantineCount: 0,
      skips: { gated: 0, backoff: 0, cooldown: 0, probation: 0, quarantined: 0, 'soft-quarantine': 0 },
      productiveSteps: 0, lastProductiveAt: 0,
      identicalFailureCount: 0, lastFailureSignature: null,
      lastGate: null, gatedSince: 0, lastGateLogAt: 0,
      starvationAlarms: 0, lastStarvationAt: 0,
    };
    jobs.set(d.name, { def: d, status });
    scheduler.register({
      name: d.name,
      intervalMs: d.intervalMs,
      startDelayMs: d.startDelayMs,
      priority: d.priority,
      pool: d.pool,
      run: () => _drive(d.name),
    });
    return status;
  }

  async function _drive(name) {
    const entry = jobs.get(name);
    if (!entry) return { skipped: 'unknown' };
    const { def, status } = entry;
    if (status.quarantined) return skip(status, 'quarantined');
    if (now() < status.backoffUntil) return skip(status, 'backoff');
    if (now() < status.cooldownUntil) return skip(status, 'cooldown');
    if (now() < status.probationUntil) return skip(status, 'probation');
    if (now() < status.softQuarantineUntil) return skip(status, 'soft-quarantine');
    const rawGate = typeof def.startGate === 'function' ? def.startGate({ status: { ...status } }) : true;
    const gate = normalizeGate(rawGate);
    status.lastGate = gate;
    if (!gate.allowed) return skip(status, 'gated', gate.reason);
    if (gate.forced) {
      status.starvationAlarms += 1;
      status.lastStarvationAt = now();
      log.error(`[coop-starvation] job=${name} reason=${gate.reason} gates=${JSON.stringify(gate.reasonBreakdown || {})}`);
      onDegraded({ job: name, reason: gate.reason || 'starvation-deadline' });
    }

    const t0 = now();
    const sliceBudgetMs = Math.max(1, Math.floor(def.sliceBudgetMs * gate.sliceBudgetScale));
    let res;
    try {
      res = (await def.step({
        sliceBudgetMs,
        deadline: t0 + sliceBudgetMs,
        // Lets a job's step function shrink its OWN per-tick batch/backfill limit while
        // under breach pressure (e.g. conversation-import lowering transcriptRowsBackfillLimit /
        // maxFilesPerRun in server.js) — reducing the WORK per slice, not just raising the ceiling,
        // so a healthy slice can actually land under hardCeilingMs instead of re-grinding the same
        // oversized unit forever. 0 when healthy; jobs that don't care can ignore the field.
        breachesWithoutProgress: status.consecutiveBreachesWithoutProgress,
      })) || {};
    } catch (e) {
      status.errorCount += 1;
      status.lastError = e && e.message ? e.message : String(e);
      if (status.lastFailureSignature === status.lastError) status.identicalFailureCount += 1;
      else {
        status.lastFailureSignature = status.lastError;
        status.identicalFailureCount = 1;
      }
      if (status.identicalFailureCount >= maxIdenticalFailures) {
        const newlyQuarantined = !status.quarantined;
        status.quarantined = true;
        status.lastReason = `identical failure x${status.identicalFailureCount}: ${status.lastError}`;
        if (newlyQuarantined) onDegraded({ job: name, reason: 'identical-failure-quarantine' });
      }
      // Exponential backoff (cap 60s) so a persistently failing job stops hot-looping but recovers.
      status.backoffUntil = now() + Math.min(60000, 1000 * 2 ** Math.min(6, status.errorCount));
      log.error(`[coop] job=${name} step failed (#${status.errorCount} identical=${status.identicalFailureCount} quarantined=${status.quarantined}): ${status.lastError}`);
      return { error: status.lastError, quarantined: status.quarantined };
    }

    const sliceMs = now() - t0;
    // Split the slice into worker SERVICE time vs QUEUE wait. The worker client stamps every
    // successful op result with a non-enumerable `__ctmOwnerTiming = { enqueuedAt, startedAt,
    // completedAt, queueMs }` (lib/db-owner-worker-client.js). Steps that forward it (as
    // `res.ownerTiming`) must NOT be charged for time spent queued behind other jobs' ops: a slow
    // unrelated op ahead of this one used to inflate sliceMs past hardCeilingMs and cooldown /
    // soft-quarantine an innocent job. Steps with no timing (main-thread work, fallback objects)
    // fall back to sliceMs — identical to the old behavior.
    const ot = res.ownerTiming;
    const timed = !!(ot && Number(ot.startedAt) > 0);
    const serviceMs = timed ? Math.max(0, Number(ot.completedAt) - Number(ot.startedAt)) : sliceMs;
    const queueMs = timed ? Math.max(0, Number(ot.queueMs) || 0) : 0;
    // A step that reports `timedOut: true` with no
    // worker timing was killed by the worker client's timeout — its "service time" is the slice wall
    // clock, not measured worker service. Say so in the log; the breach decision still uses serviceMs.
    const serviceField = (!timed && res.timedOut === true) ? 'serviceMs=unknown timedOut=1' : `serviceMs=${serviceMs}`;
    status.lastServiceMs = serviceMs; status.lastQueueMs = queueMs;
    status.maxQueueMs = Math.max(status.maxQueueMs || 0, queueMs);
    // A completed slice starts a fresh gated interval even when it was a successful no-op.
    // Keep this separate from the productive-work counters below: `items === 0` is still a
    // successful scheduler cycle, but it must not claim recovery from repeated step failures.
    status.gatedSince = 0;
    status.lastGateLogAt = 0;
    status.steps += 1;
    status.lastSliceMs = sliceMs;
    status.lastResult = summarizeResult(res);
    status.lastAttribution = res.attribution || res.slowestCandidate || res.lastCandidate || null;
    if (typeof res.remaining === 'number') status.remaining = res.remaining;
    else if (res.hasMore === false) status.remaining = 0;
    // Any completed slice ends the prior gated interval. Failure counters remain stricter:
    // only productive work below proves that a repeatedly failing job has recovered.
    // Progress signal: `res.items` is the cheap count every registered job's step already returns
    // (conversation-import: rows imported; reindex-debt: rows written; media-journal: entries
    // applied; …) — see the log schema at the top of this file. Reused for both the existing
    // failure-recovery reset below and the breach-without-progress breaker.
    // A cooperative import slice that advances the committed BYTE cursor has made
    // progress even when it produced no rows (a skipped oversized Codex line moves the cursor and
    // returns items:0). Steps surface that as the optional `progressBytes` field, so the breaker
    // never soft-quarantines a job that is genuinely moving bytes.
    const madeProgress = Number(res.items) > 0 || Number(res.progressBytes) > 0;
    if (madeProgress) {
      status.productiveSteps += 1;
      status.lastProductiveAt = now();
      status.errorCount = 0;
      status.identicalFailureCount = 0;
      status.lastFailureSignature = null;
      status.lastError = null;
      status.backoffUntil = 0;
      // A productive slice — however slow — proves the job is converging; clear the
      // breach-without-progress streak so it never soft-quarantines mid-drain.
      status.consecutiveBreachesWithoutProgress = 0;
    }

    if (serviceMs > def.hardCeilingMs) {
      // A ceiling breach is recoverable: enter a capped exponential cooldown rather than permanently
      // quarantining, so a cold-source slice or transient worker stall cannot freeze freshness until
      // a process restart. After `maxBreaches`, use a probation cooldown with explicit attribution
      // instead of sticky quarantine; the next healthy slice clears the breach streak.
      status.ceilingBreaches += 1;
      status.lastReason = `ceiling ${serviceMs}ms>${def.hardCeilingMs}ms`;
      // The progress-aware circuit breaker. A job that breaches the ceiling AND makes zero net
      // progress `breachBreakerN` times running is put into a long soft-quarantine instead of another
      // cooldown/probation cycle that would just retry it every few seconds forever.
      if (progressBreakerEnabled && !madeProgress) {
        status.consecutiveBreachesWithoutProgress += 1;
        if (status.consecutiveBreachesWithoutProgress >= breachBreakerN) {
          status.softQuarantineCount += 1;
          // A job may cap its OWN soft-quarantine wait (`def.softQuarantineMaxMs`); jobs
          // without the field keep the scheduler-wide `softQuarantineMaxMs` exactly as before.
          const cap = Number.isFinite(def.softQuarantineMaxMs) && def.softQuarantineMaxMs > 0
            ? Math.min(softQuarantineMaxMs, Math.max(1_000, def.softQuarantineMaxMs))
            : softQuarantineMaxMs;
          const softWait = Math.min(cap, softQuarantineBaseMs * 2 ** Math.min(10, status.softQuarantineCount - 1));
          status.softQuarantineUntil = now() + softWait;
          log.error(`[coop-watchdog] job=${name} sliceMs=${sliceMs} ${serviceField} queueMs=${queueMs} ceilingMs=${def.hardCeilingMs} action=soft-quarantine reason=breach-without-progress breaches=${status.ceilingBreaches} breachesWithoutProgress=${status.consecutiveBreachesWithoutProgress} retryInMs=${softWait}${formatAttribution(status.lastAttribution)}`);
          return { ...res, softQuarantine: true, sliceMs };
        }
      }
      if (status.ceilingBreaches >= maxBreaches) {
        const wait = Math.min(60000, 1000 * 2 ** Math.min(6, status.ceilingBreaches));
        status.probationUntil = now() + wait;
        log.error(`[coop-watchdog] job=${name} sliceMs=${sliceMs} ${serviceField} queueMs=${queueMs} ceilingMs=${def.hardCeilingMs} action=probation breaches=${status.ceilingBreaches} retryInMs=${wait}${formatAttribution(status.lastAttribution)}`);
        return { ...res, probation: true, sliceMs };
      }
      const wait = Math.min(60000, 1000 * 2 ** Math.min(6, status.ceilingBreaches));
      status.cooldownUntil = now() + wait;
      log.error(`[coop-watchdog] job=${name} sliceMs=${sliceMs} ${serviceField} queueMs=${queueMs} ceilingMs=${def.hardCeilingMs} action=cooldown breaches=${status.ceilingBreaches} retryInMs=${wait}${formatAttribution(status.lastAttribution)}`);
      return { ...res, cooldown: true, sliceMs };
    }
    // A within-budget slice clears the breach streak (healthy again).
    if (status.ceilingBreaches > 0) {
      status.ceilingBreaches = 0;
      status.lastReason = null;
      status.probationUntil = 0;
    }

    if (process.env.CTM_COOP_LOG === '1') {
      const rem = (typeof res.remaining === 'number') ? res.remaining : '?';
      log.error(`[coop] job=${name} sliceMs=${sliceMs} items=${res.items != null ? res.items : '?'} hasMore=${!!res.hasMore} remaining=${rem} cooldownMs=0`);
    }
    if (res.hasMore) scheduler.wake(name, 'coop-redrive');
    return { ...res, sliceMs };
  }

  function statusReport() {
    return [...jobs.values()].map(({ status }) => ({ ...status, skips: { ...status.skips } }));
  }

  function releaseQuarantine(name, reason = 'manual-release') {
    const status = jobs.get(name)?.status;
    if (!status) return false;
    status.quarantined = false;
    status.errorCount = 0;
    status.identicalFailureCount = 0;
    status.lastFailureSignature = null;
    status.lastReason = reason;
    status.backoffUntil = 0;
    // One operator lever clears both quarantine mechanisms (exception-only `quarantined`
    // and the breach-without-progress `softQuarantineUntil`), mirroring the additive-column /
    // operator-clears pattern used by the reindex-debt quarantine.
    status.softQuarantineUntil = 0;
    status.softQuarantineCount = 0;
    status.consecutiveBreachesWithoutProgress = 0;
    return true;
  }

  function skip(status, reason, gateReason = null) {
    if (Object.hasOwn(status.skips, reason)) status.skips[reason] += 1;
    if (reason === 'gated') {
      const at = now();
      if (status.gatedSince <= 0) status.gatedSince = at;
      if (status.lastGateLogAt <= 0 || at - status.lastGateLogAt >= gateLogIntervalMs) {
        const seconds = Math.max(0, Math.floor((at - status.gatedSince) / 1000));
        log.error(`[coop] job=${status.name} gated for ${seconds}s (reason=${gateReason || 'gated'}, skips=${status.skips.gated})`);
        status.lastGateLogAt = at;
      }
    }
    return { skipped: reason, ...(gateReason ? { reason: gateReason } : {}) };
  }

  return { register, statusReport, releaseQuarantine, _drive };
}

function normalizeGate(value) {
  if (value && typeof value === 'object') {
    return {
      allowed: value.allowed !== false,
      reason: String(value.reason || (value.allowed === false ? 'gated' : 'allowed')),
      sliceBudgetScale: Math.max(0.01, Math.min(1, Number(value.sliceBudgetScale) || 1)),
      forced: value.forced === true,
      reasonBreakdown: value.reasonBreakdown || null,
    };
  }
  return {
    allowed: value !== false,
    reason: value === false ? 'gated' : 'allowed',
    sliceBudgetScale: 1,
    forced: false,
    reasonBreakdown: null,
  };
}

function summarizeResult(res = {}) {
  const out = {};
  for (const key of [
    'hasMore', 'remaining', 'remainingBytes', 'imported', 'scanned', 'failed', 'candidates', 'total', 'probation',
    'limitReason', 'lastImportReason', 'lastImportPriority', 'lastImportStaleBytes',
  ]) {
    if (res[key] !== undefined) out[key] = res[key];
  }
  return out;
}

function formatAttribution(attribution) {
  if (!attribution || typeof attribution !== 'object') return '';
  const compact = {};
  for (const key of ['file', 'sessionId', 'reason', 'priority', 'staleBytes', 'durationMs']) {
    if (attribution[key] !== undefined && attribution[key] !== null) compact[key] = attribution[key];
  }
  if (Object.keys(compact).length === 0) return '';
  try {
    return ` attribution=${JSON.stringify(compact)}`;
  } catch {
    return '';
  }
}

// Single source of truth for whether the cooperative scheduler / chunked-import routing is active.
// DEFAULT ON: the feature is enabled unless CTM_COOP_SCHEDULER is explicitly set to a disable value
// ('0', 'false', 'off', 'no', case-insensitive). This is the documented kill switch — set
// CTM_COOP_SCHEDULER=0 to fall back to the legacy inline import + non-sliced registration.
function coopSchedulerEnabled(env = process.env) {
  const v = String(env.CTM_COOP_SCHEDULER ?? '').trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
}

module.exports = { createCoopScheduler, coopSchedulerEnabled };
