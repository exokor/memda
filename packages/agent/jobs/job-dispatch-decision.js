'use strict';
/**
 * Job dispatch decision — the ONE failure policy.
 *
 * Moved here from skills/skill-dispatch-decision.js: the function was
 * `decideSkillDispatch(skill, ctx)` over a `skills` row; it is now
 * `decideJobDispatch(job, ctx)` over a `jobs` row (migration 91).
 *
 * What moved UNCHANGED: the backoff table, the cap of 10, the three half-open
 * probes and their deterministic FNV-1a jitter.
 *
 * What changed:
 *   - the trigger switch that lived in skills/trigger-registry.js
 *     (registerTrigger/getTrigger + the manual/webhook/event stubs) is folded
 *     in here as resolveJobTrigger(): once | interval | calendar. These are the
 *     three values jobs.trigger_kind CHECKs, so the registry's plugin shape
 *     (and its webhook/event/manual stubs) has no callers left in this path.
 *   - the row carries its own failure state (consecutive_failures,
 *     probe_attempts, last_probe_at_ms, paused_at_ms) instead of the caller
 *     re-deriving a streak from a run-history array.
 *   - connection gate: a job whose connection is unusable is skipped
 *     with reason connection_<state>. That skip records nothing: no job_runs
 *     row, no failure, no probe attempt, no backoff advance.
 *   - catch-up: a job that was due while the host slept runs once, at the
 *     first tick after wake, with trigger 'catch_up'. Missed occurrences are
 *     never replayed; the next next_run_at_ms is computed from `now`.
 *
 * Default backoff schedule, table-driven.
 * Borrowed verbatim from OpenClaw's DEFAULT_ERROR_BACKOFF_SCHEDULE_MS
 * (src/cron/service/jobs.ts:41-47). Values picked to match the shape
 * of typical transient-failure decay: short retries early when most
 * failures clear quickly, long cooldowns later when failures are clearly
 * persistent.
 *
 * 1st failure → no backoff (`run` immediately on next tick — most
 *               transient errors clear instantly, e.g. brief network
 *               blip)
 * 2nd failure → 30s
 * 3rd failure → 60s
 * 4th failure → 5min
 * 5th failure → 15min
 * 6th+ failure → 60min (cap; failure-alert fires + auto_disable at 10)
 */
const DEFAULT_BACKOFF_SCHEDULE_MS = [
  30_000,
  60_000,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
];
const { normalizeSkillSchedule, calendarDue, parseScheduleToIntervalMs } = require('../skills/skill-schedule');

// SQLite `datetime('now', ...)` emits UTC as `YYYY-MM-DD HH:MM:SS[.SSS]` with
// no zone designator. ECMAScript parses a space-separated, zone-less string
// as LOCAL time, so a row stamped that way reads hours in the future on any
// host west of UTC → elapsed goes negative → a due job reports `not_due` until
// the local/UTC offset has passed. jobs/job_runs hold epoch ms (JSON-stable,
// no zone ambiguity), but the pre-migration `tasks`/`skills` rows this
// replaced — and any hand-stamped row — still carry the string shape, so the
// normalizer stays.
const SQLITE_UTC_RE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/;

function lastRunToMs(lastRun) {
  if (typeof lastRun === 'string') {
    const m = SQLITE_UTC_RE.exec(lastRun.trim());
    if (m) return Date.parse(`${m[1]}T${m[2]}Z`);
  }
  return new Date(lastRun).getTime();
}

// The frozen reason vocabulary. Every value decideJobDispatch can return is
// listed here so a UI can render "why didn't this job run" without reading
// source, and so a typo'd reason fails a test instead of reaching the API.
const DISPATCH_REASONS = Object.freeze([
  'due',
  'probe',
  'not_due',
  'disabled',
  'auto_disabled',
  'auto_disabled_exhausted',
  'just_auto_disabled',
  'backed_off',
  'invalid_schedule',
  'unknown_trigger',
  'connection_degraded',
  'connection_reconnect_required',
  'connection_disabled',
]);

// jobs.trigger_kind (migration 91 CHECK) — the switch that replaced
// skills/trigger-registry.js.
const TRIGGER_KINDS = Object.freeze(['once', 'interval', 'calendar']);

// The connection states a runner may report for job.requires_connection.
// Only reconnect_required/disabled gate dispatch. 'degraded' still runs (it is
// advisory — the next successful probe clears it) and 'unknown' still runs
// (nothing has probed this connection yet; blocking on absence of evidence
// would stop every job that declares a requirement until the connections table ships).
const CONNECTION_STATES = Object.freeze(['ok', 'unknown', 'degraded', 'reconnect_required', 'disabled']);

// Minimum admissible interval. Guards against a typo'd
// "every 1s" (or similar) turning into a runaway dispatch loop — every
// bundled SKILL.md schedule is >= this floor today (the tightest one sits
// exactly on it). The
// floor itself lives in skills/skill-schedule.js (MIN_INTERVAL_MS).
const MIN_SCHEDULE_INTERVAL_MS = 30_000;

// A job declared with no usable cadence takes the historical 5-minute
// interval rather than never running. Logged once per job (see
// logDefaultIntervalOnce).
const DEFAULT_INTERVAL_MS = 300_000;

// Catch-up threshold: a job whose next_run_at_ms is further behind than
// this did not merely reach its slot — the host was asleep or the daemon was
// down. Same execution, different trigger label, so run history can say why it
// fired off-schedule. Missed occurrences are never replayed: exactly one run
// happens, and the following next_run_at_ms is computed from `now`.
const CATCH_UP_THRESHOLD_MS = 300_000;

// Per-job (not per-process) one-time warn when a job has neither
// a numeric interval nor a parseable schedule and silently gets the 5-minute
// default. Bounded by the job population; keyed by id||name so a rename
// re-warns once (acceptable — rare event).
const _defaultIntervalWarned = new Set();

function logDefaultIntervalOnce(job) {
  const key = job?.id || job?.name || 'unknown';
  if (_defaultIntervalWarned.has(key)) return;
  _defaultIntervalWarned.add(key);
  console.warn(
    `[job-dispatch] Applying default 5-minute interval to job "${job?.name || job?.id || 'unknown'}"`,
  );
}

function backoffForFailureCount(consecutiveFailures, schedule = DEFAULT_BACKOFF_SCHEDULE_MS) {
  if (consecutiveFailures < 2) return 0;
  // -2 because 1st failure has no backoff; 2nd failure → schedule[0].
  const idx = Math.min(consecutiveFailures - 2, schedule.length - 1);
  return schedule[Math.max(0, idx)] ?? schedule[schedule.length - 1];
}

/**
 * Self-heal (half-open circuit breaker) defaults. Once a job is auto-paused
 * (10 consecutive failures), the dispatcher periodically runs a single "probe"
 * — one real execution — to test whether the underlying fault has cleared. The
 * runner closes the breaker on success (re-enable + reset) and, after
 * MAX_PROBE_ATTEMPTS failed probes, escalates to a human and stops probing.
 *
 * The schedule grows so transient faults (expired token, network blip) heal
 * within the hour while permanent faults (revoked permission, missing binary)
 * don't thrash: 1h → 6h → 24h.
 */
const DEFAULT_PROBE_SCHEDULE_MS = [
  60 * 60_000,        // probe 1: 1h after auto-disable
  6 * 60 * 60_000,    // probe 2: 6h after probe 1
  24 * 60 * 60_000,   // probe 3: 24h after probe 2
];
const DEFAULT_MAX_PROBE_ATTEMPTS = 3;
const PROBE_JITTER_FRACTION = 0.1; // ±10% spread to avoid a thundering herd

// Consecutive failures that auto-pause a job ("the cap 10"). Exported so the
// store's finishRun — the write that actually flips enabled=0 — uses the same
// number the decision function compares against, instead of a second literal.
const DEFAULT_CONSECUTIVE_FAILURE_CAP = 10;

// Small deterministic string hash (FNV-1a, 32-bit) used to derive STABLE
// per-(job, attempt) jitter. Stable matters: if jitter used Math.random the
// computed next-probe time would jump every tick and the "is it due yet" gate
// would flap. Deterministic jitter still de-synchronizes different jobs.
function _hashString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Delay (ms) before the next recovery probe, with deterministic jitter.
 * @param {number} attempts - probes already made (0 = first probe)
 * @param {Object} [opts]
 * @param {string} [opts.seed] - stable per-job seed (id/name); omit for no jitter
 * @param {Array<number>} [opts.schedule]
 * @returns {number}
 */
function probeDelayFor(attempts, opts = {}) {
  const schedule = Array.isArray(opts.schedule) && opts.schedule.length
    ? opts.schedule
    : DEFAULT_PROBE_SCHEDULE_MS;
  const base = schedule[Math.min(Math.max(0, attempts), schedule.length - 1)];
  if (!opts.seed) return base;
  const frac = (_hashString(`${opts.seed}:${attempts}`) % 1000) / 1000; // 0..1
  const delta = base * PROBE_JITTER_FRACTION * (frac * 2 - 1);          // ±10%
  return Math.round(base + delta);
}

/**
 * The trigger switch (was skills/trigger-registry.js).
 *
 * A `jobs` row declares `trigger_kind` (schema CHECK: once|interval|calendar)
 * plus `trigger_spec` — the shared schedule grammar for interval/calendar
 * ('every 30m', 'hourly', 'daily at 7am', 'weekly on monday at 8am') and an
 * ISO instant (or epoch ms) for `once`.
 *
 * Returns a resolved trigger, or `{ok: false, reason}` where reason is the
 * grammar's own refusal (`invalid_schedule`/`invalid_interval`/
 * `conflicting_schedule`/`invalid_timezone`) or `unknown_trigger_kind`.
 *
 * A declared kind whose spec parses to the OTHER family is a conflict, not a
 * silent reinterpretation: `interval` + 'daily at 7am' is a bug in the row.
 */
function resolveJobTrigger(job, { timeZone } = {}) {
  const kind = job?.trigger_kind;
  const spec = job?.trigger_spec;
  if (kind === 'once') {
    const at = typeof spec === 'number' ? spec : Date.parse(String(spec == null ? '' : spec).trim());
    if (!Number.isFinite(at)) return { ok: false, reason: 'invalid_instant', trigger_kind: kind };
    return { ok: true, kind: 'once', nextRunAtMs: at };
  }
  if (kind === 'interval' || kind === 'calendar') {
    if (typeof spec !== 'string' || spec.trim() === '') {
      // No usable cadence: take the historical 5-minute default rather than
      // never running, and say so once.
      logDefaultIntervalOnce(job);
      return { ok: true, kind: 'interval', intervalMs: DEFAULT_INTERVAL_MS, defaulted: true };
    }
    const normalized = normalizeSkillSchedule({ schedule: spec }, { timeZone });
    if (normalized.kind === 'invalid') return { ok: false, reason: normalized.reason, trigger_kind: kind };
    if (kind === 'interval' && normalized.kind !== 'interval') {
      return { ok: false, reason: 'conflicting_schedule', trigger_kind: kind };
    }
    if (kind === 'calendar' && normalized.kind !== 'calendar') {
      return { ok: false, reason: 'conflicting_schedule', trigger_kind: kind };
    }
    if (normalized.kind === 'calendar') return { ok: true, kind: 'calendar', schedule: normalized };
    return { ok: true, kind: 'interval', intervalMs: normalized.intervalMs };
  }
  return { ok: false, reason: 'unknown_trigger_kind', trigger_kind: kind };
}

/**
 * The next instant a calendar-triggered job is due, strictly after `now`.
 * `calendarDue` answers "has this occurrence passed?", which is the wrong
 * question at schedule time; when it has, walk exactly one occurrence further.
 * (This is the "missed occurrences are never replayed" rule made mechanical.)
 */
function nextCalendarAtMs(schedule, now) {
  const first = calendarDue(schedule, { now, lastRun: null });
  if (first.due) {
    const following = calendarDue(schedule, { now: first.occurrenceAt, lastRun: first.occurrenceAt });
    return following.nextDueAt ?? null;
  }
  return first.nextDueAt ?? null;
}

/**
 * next_run_at_ms for a job, computed at `now` from its own schedule. Used by
 * createJob and by migrateLegacyScheduledWork; the runner normally reads the
 * materialized jobs.next_run_at_ms instead of recomputing.
 *
 * `once` keeps its declared instant. `interval` is `now + intervalMs`.
 * `calendar` is the next occurrence strictly after `now`. Returns null when
 * the trigger does not resolve.
 */
function nextRunAtMsFor(job, { now = Date.now(), timeZone } = {}) {
  const trigger = resolveJobTrigger(job, { timeZone });
  if (!trigger.ok) return null;
  if (trigger.kind === 'once') return trigger.nextRunAtMs;
  if (trigger.kind === 'interval') return now + trigger.intervalMs;
  return nextCalendarAtMs(trigger.schedule, now);
}

/**
 * Pure decision function for job dispatch — the ONE failure policy.
 *
 * Pure: no DB writes, no telemetry. Caller owns side-effects.
 *
 * @param {Object} job - Row from the jobs table.
 * @param {Object} ctx
 * @param {number} ctx.now - epoch ms (for testability)
 * @param {string} [ctx.connectionState='ok'] - ok|unknown|degraded|reconnect_required|disabled
 * @param {number} [ctx.consecutiveFailureCap=10] - threshold for auto-pause
 * @param {number} [ctx.maxProbeAttempts=3]
 * @param {Array<number>} [ctx.backoffSchedule]
 * @param {Array<number>} [ctx.probeSchedule]
 * @param {boolean} [ctx.selfHealEnabled=true]
 * @param {string} [ctx.timeZone]
 * @returns {{ decision: 'run'|'skip', reason: string,
 *             trigger?: 'schedule'|'catch_up'|'probe', details?: Object }}
 */
function decideJobDispatch(job, ctx = {}) {
  if (!job) throw new Error('decideJobDispatch requires job');
  const now = ctx.now ?? Date.now();
  const cap = ctx.consecutiveFailureCap ?? DEFAULT_CONSECUTIVE_FAILURE_CAP;

  // Backoff schedule resolution:
  //   1. ctx.backoffSchedule explicitly passed          (highest priority)
  //   2. job.retry.backoff_schedule_ms (from SKILL.md)
  //   3. DEFAULT_BACKOFF_SCHEDULE_MS table              (default)
  //
  // Legacy ctx.backoffBaseMs / ctx.backoffMaxMs are still honored for callers
  // that override the entire backoff calculation, but are deprecated — prefer
  // passing a schedule.
  let schedule = DEFAULT_BACKOFF_SCHEDULE_MS;
  if (Array.isArray(ctx.backoffSchedule) && ctx.backoffSchedule.length > 0) {
    schedule = ctx.backoffSchedule;
  } else if (job.retry && Array.isArray(job.retry.backoff_schedule_ms) && job.retry.backoff_schedule_ms.length > 0) {
    schedule = job.retry.backoff_schedule_ms;
  }
  if (ctx.backoffBaseMs != null) {
    const base = ctx.backoffBaseMs;
    const max = ctx.backoffMaxMs ?? 7200000;
    const synth = [];
    for (let i = 0; i < 10; i++) {
      const v = Math.min(base * Math.pow(2, i), max);
      synth.push(v);
      if (v >= max) break;
    }
    schedule = synth;
  }

  // (a) Connection gate. A job whose connection is unusable is skipped
  // and records NOTHING: no job_runs row, no failure, no probe advance. A
  // 'degraded' or 'unknown' connection still runs — degraded is advisory, and
  // until the connections table exists the runner reports 'unknown' for
  // every job that declares a requirement.
  const connectionState = ctx.connectionState || 'ok';
  if (connectionState === 'reconnect_required' || connectionState === 'disabled') {
    return {
      decision: 'skip',
      reason: `connection_${connectionState}`,
      details: {
        connection_state: connectionState,
        requires_connection: job.requires_connection ?? null,
      },
    };
  }
  const degraded = connectionState === 'degraded';
  // The run reason for a degraded connection is its own vocabulary entry — the
  // run still happens, but the row's reason says the connection is not healthy.
  const runReason = degraded ? 'connection_degraded' : 'due';

  // (b) Trigger switch (once/interval/calendar). An unparseable cadence never
  // dispatches: the row stays visible in the UI with a reason instead of
  // silently running on a guessed interval.
  const trigger = resolveJobTrigger(job, { timeZone: ctx.timeZone });
  if (!trigger.ok) {
    return {
      decision: 'skip',
      reason: trigger.reason === 'unknown_trigger_kind' ? 'unknown_trigger' : 'invalid_schedule',
      details: { reason: trigger.reason, trigger_kind: job.trigger_kind ?? null },
    };
  }

  // Disabled state — distinguish auto-pause (failure history) from
  // user/operator disable. The reason matters for the UI: an auto-paused job is
  // recoverable by re-enabling; a user-disabled one was an explicit choice.
  if (!job.enabled) {
    const pausedReason = job.paused_reason || null;
    if (pausedReason === 'auto_disabled') {
      // Half-open self-heal: after a growing cooldown, allow ONE probe run to
      // test whether the fault cleared. Gated by ctx.selfHealEnabled (default
      // ON). Only auto_disabled rows are probed; user-disabled rows are never
      // resurrected.
      const selfHeal = ctx.selfHealEnabled !== false;
      const maxAttempts = ctx.maxProbeAttempts ?? DEFAULT_MAX_PROBE_ATTEMPTS;
      const attempts = Math.max(0, Number(job.probe_attempts) || 0);
      const base = { since: job.paused_at_ms ?? null, why: 'auto_disabled' };
      if (selfHeal && attempts < maxAttempts) {
        const anchorRaw = Number(job.last_probe_at_ms ?? job.paused_at_ms);
        const anchor = Number.isFinite(anchorRaw) ? anchorRaw : now;
        const delay = probeDelayFor(attempts, { seed: job.id || job.name, schedule: ctx.probeSchedule });
        const nextProbeAt = anchor + delay;
        if (now >= nextProbeAt) {
          return {
            decision: 'run',
            reason: 'probe',
            trigger: 'probe',
            details: { attempt: attempts + 1, max: maxAttempts, ...base },
          };
        }
        return {
          decision: 'skip',
          reason: 'auto_disabled',
          details: { ...base, attempts, next_probe_at: nextProbeAt },
        };
      }
      // Probes exhausted (or self-heal disabled) → stay paused. The exhausted
      // reason lets the UI show "needs attention" vs "recovering".
      return {
        decision: 'skip',
        reason: (selfHeal && attempts >= maxAttempts) ? 'auto_disabled_exhausted' : 'auto_disabled',
        details: { ...base, attempts },
      };
    }
    return { decision: 'skip', reason: 'disabled', details: { paused_reason: pausedReason } };
  }

  // Consecutive failures are a COLUMN on the job row (reset on success, +1 on
  // failed/timed_out) — not a scan of run history.
  const consecutiveFailures = Math.max(0, Number(job.consecutive_failures) || 0);

  // Auto-pause transition: cap hit THIS tick. The caller is responsible for
  // flipping enabled=0 / paused_reason='auto_disabled' and stamping
  // paused_at_ms — this function only reports the transition.
  if (consecutiveFailures >= cap) {
    return {
      decision: 'skip',
      reason: 'just_auto_disabled',
      details: { consecutive_failures: consecutiveFailures, cap },
    };
  }

  // Exponential backoff: table-driven schedule.
  // First failure → no backoff (immediate retry next tick).
  // 2nd-Nth → schedule[idx]; beyond the table → cap at last entry.
  if (consecutiveFailures >= 2) {
    const backoffMs = backoffForFailureCount(consecutiveFailures, schedule);
    const lastFinishedAt = Number(job.last_run_at_ms) || 0;
    const nextAllowedAt = lastFinishedAt + backoffMs;
    if (now < nextAllowedAt) {
      return {
        decision: 'skip',
        reason: 'backed_off',
        details: {
          consecutive_failures: consecutiveFailures,
          next_allowed_at: nextAllowedAt,
          backoff_ms: backoffMs,
          schedule_source: Array.isArray(ctx.backoffSchedule) && ctx.backoffSchedule.length ? 'ctx'
            : (job.retry?.backoff_schedule_ms ? 'job' : 'default'),
        },
      };
    }
  }

  // Due check. jobs.next_run_at_ms is the materialized next occurrence — the
  // runner writes it after every run from this job's schedule at that moment,
  // so the dispatch gate is a comparison, not a recomputation. A NULL
  // next_run_at_ms means "never scheduled" (a row inserted straight into the
  // table, or a job whose schedule field is empty): run it now rather than
  // wait an interval the caller never declared.
  const materialized = job.next_run_at_ms == null ? null : Number(job.next_run_at_ms);
  let dueAt = Number.isFinite(materialized) ? materialized : null;
  if (dueAt == null && trigger.kind === 'once') dueAt = trigger.nextRunAtMs;
  const details = {
    trigger_kind: trigger.kind,
    next_run_at_ms: dueAt,
    ...(trigger.intervalMs ? { interval_ms: trigger.intervalMs } : {}),
    ...(degraded ? { connection_state: connectionState } : {}),
  };
  if (dueAt == null) {
    return { decision: 'run', reason: runReason, trigger: 'schedule', details };
  }
  if (now < dueAt) {
    return {
      decision: 'skip',
      reason: 'not_due',
      details: { ...details, remaining_ms: dueAt - now },
    };
  }
  return {
    decision: 'run',
    reason: runReason,
    trigger: (now - dueAt) > CATCH_UP_THRESHOLD_MS ? 'catch_up' : 'schedule',
    details,
  };
}

module.exports = {
  decideJobDispatch,
  resolveJobTrigger,
  nextRunAtMsFor,
  nextCalendarAtMs,
  DEFAULT_BACKOFF_SCHEDULE_MS,
  backoffForFailureCount,
  DEFAULT_PROBE_SCHEDULE_MS,
  DEFAULT_MAX_PROBE_ATTEMPTS,
  DEFAULT_CONSECUTIVE_FAILURE_CAP,
  probeDelayFor,
  DISPATCH_REASONS,
  TRIGGER_KINDS,
  CONNECTION_STATES,
  CATCH_UP_THRESHOLD_MS,
  DEFAULT_INTERVAL_MS,
  MIN_SCHEDULE_INTERVAL_MS,
  lastRunToMs,
  parseScheduleToIntervalMs,
};
