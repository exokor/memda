'use strict';
/**
 * pure-function decideJobDispatch.
 *
 * Ported from tests/skill-dispatch-decision.test.js (git mv). Every original
 * case is kept; the row shape changed from a `skills` row (last_run,
 * auto_disabled_at, trigger_type, trigger_config, plus a recentExecutions[]
 * streak passed in ctx) to a `jobs` row (next_run_at_ms, consecutive_failures,
 * probe_attempts, last_probe_at_ms, paused_reason, paused_at_ms, trigger_kind,
 * trigger_spec), and three cases are adaptations rather than literal ports
 * because their subject was removed:
 *
 *   - the `registerTrigger(...)` registry-override case: skills/trigger-registry.js
 *     is folded in as the once/interval/calendar switch — the plugin
 *     shape it asserted is gone, so the case is replaced by a closed-set test
 *     (TRIGGER_KINDS + an out-of-set kind refusing).
 *   - `no_trigger` (trigger_type='webhook'): no job row can spell that
 *     (jobs.trigger_kind CHECKs once|interval|calendar), so the webhook/manual
 *     cases collapse into the out-of-set `unknown_trigger` case.
 *   - `recentExecutions` streaks: the streak is now the consecutive_failures
 *     column, so the streak assertions read the column.
 *
 * The connection gate (reconnect_required / disabled /
 * degraded / unknown), catch_up vs schedule, and no-replay.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const {
  decideJobDispatch,
  nextRunAtMsFor,
  DISPATCH_REASONS,
  TRIGGER_KINDS,
  CATCH_UP_THRESHOLD_MS,
  DEFAULT_PROBE_SCHEDULE_MS,
  lastRunToMs,
} = require('../jobs/job-dispatch-decision');

const NOW = new Date('2026-04-25T12:00:00Z').getTime();

function fakeJob(overrides) {
  return Object.assign({
    id: 'job-1',
    name: 'test',
    enabled: 1,
    paused_reason: null,
    paused_at_ms: null,
    consecutive_failures: 0,
    probe_attempts: 0,
    last_probe_at_ms: null,
    trigger_kind: 'interval',
    trigger_spec: 'every 60s',
    next_run_at_ms: null,
    last_run_at_ms: null,
  }, overrides);
}

describe('decideJobDispatch', () => {
  it('returns run/due when the job is enabled, due, and not failing', () => {
    const decision = decideJobDispatch(fakeJob({ next_run_at_ms: NOW - 120000 }), { now: NOW });
    assert.strictEqual(decision.decision, 'run');
    assert.strictEqual(decision.reason, 'due');
    assert.strictEqual(decision.trigger, 'schedule');
  });

  it('returns run/due when the job has never been scheduled (no next_run_at_ms)', () => {
    const decision = decideJobDispatch(fakeJob({ next_run_at_ms: null }), { now: NOW });
    assert.strictEqual(decision.decision, 'run');
    assert.strictEqual(decision.reason, 'due');
  });

  it('returns skip/not_due when the interval has not elapsed', () => {
    const decision = decideJobDispatch(fakeJob({ next_run_at_ms: NOW + 30000 }), { now: NOW });
    assert.strictEqual(decision.decision, 'skip');
    assert.strictEqual(decision.reason, 'not_due');
    assert.strictEqual(decision.details.interval_ms, 60000);
    assert.strictEqual(decision.details.remaining_ms, 30000);
  });

  it('uses a weekly trigger_spec for due dispatch instead of the five-minute default', () => {
    const weekly = fakeJob({ trigger_spec: 'every 604800s' });
    for (const [nextRunDeltaMs, expectedDecision, expectedReason] of [
      [5 * 60_000, 'skip', 'not_due'],
      [1, 'skip', 'not_due'],
      [0, 'run', 'due'],
    ]) {
      const decision = decideJobDispatch(
        { ...weekly, next_run_at_ms: NOW + nextRunDeltaMs },
        { now: NOW },
      );
      assert.strictEqual(decision.decision, expectedDecision, `next run in ${nextRunDeltaMs}ms`);
      assert.strictEqual(decision.reason, expectedReason, `next run in ${nextRunDeltaMs}ms`);
      if (expectedReason === 'not_due') {
        assert.strictEqual(decision.details.interval_ms, 604_800_000);
      }
    }
  });

  it('admits calendar schedules only after wall time and catches up once', () => {
    const job = fakeJob({
      trigger_kind: 'calendar',
      trigger_spec: 'daily at 7am',
      // 07:00 America/Los_Angeles on 2026-07-01 == 14:00Z.
      next_run_at_ms: Date.parse('2026-07-01T14:00:00Z'),
    });
    const before = decideJobDispatch(job, { now: Date.parse('2026-07-01T13:59:00Z'), timeZone: 'America/Los_Angeles' });
    assert.strictEqual(before.reason, 'not_due');

    const due = decideJobDispatch(job, { now: Date.parse('2026-07-01T14:00:00Z'), timeZone: 'America/Los_Angeles' });
    assert.strictEqual(due.reason, 'due');

    // Already ran today: the materialized next occurrence is TOMORROW's 7am,
    // so an evening tick is not due again.
    const repeated = decideJobDispatch(
      { ...job, next_run_at_ms: Date.parse('2026-07-02T14:00:00Z') },
      { now: Date.parse('2026-07-01T20:00:00Z'), timeZone: 'America/Los_Angeles' },
    );
    assert.strictEqual(repeated.reason, 'not_due');
  });

  it('rejects a trigger_spec that parses to the other cadence family', () => {
    const decision = decideJobDispatch(
      fakeJob({ trigger_kind: 'interval', trigger_spec: 'daily at 7am' }),
      { now: NOW },
    );
    assert.strictEqual(decision.decision, 'skip');
    assert.strictEqual(decision.reason, 'invalid_schedule');
    assert.strictEqual(decision.details.reason, 'conflicting_schedule');
  });

  it('returns invalid_schedule for malformed numeric declarations', () => {
    const decision = decideJobDispatch(
      fakeJob({ trigger_kind: 'interval', trigger_spec: 'every true minutes' }),
      { now: NOW },
    );
    assert.strictEqual(decision.reason, 'invalid_schedule');
    assert.ok(DISPATCH_REASONS.includes(decision.reason));
  });

  describe('SQLite datetime() timestamps are read as UTC, not host-local', () => {
    // Pin a zone west of UTC so a zone-less string misparsed as local
    // lands in the future (negative elapsed) — the exact shape of the
    // provider-auth-block integration red. Node re-reads TZ on change.
    const prevTz = process.env.TZ;
    before(() => { process.env.TZ = 'America/New_York'; });
    after(() => {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
    });

    it('treats "YYYY-MM-DD HH:MM:SS" as the same instant as its ISO-Z twin', () => {
      const sqliteShape = '2026-04-25 11:50:00'; // datetime('now','-10 minutes') at NOW
      assert.strictEqual(lastRunToMs(sqliteShape), NOW - 10 * 60_000);
      assert.strictEqual(lastRunToMs('2026-04-25T11:50:00.000Z'), NOW - 10 * 60_000);
      const decision = decideJobDispatch(
        fakeJob({ trigger_spec: 'every 30s', next_run_at_ms: NOW - 600000 }),
        { now: NOW },
      );
      assert.strictEqual(decision.reason, 'due', JSON.stringify(decision));
    });
  });

  it('returns skip/disabled when enabled=0 with no auto-pause reason', () => {
    const decision = decideJobDispatch(fakeJob({ enabled: 0 }), { now: NOW });
    assert.strictEqual(decision.decision, 'skip');
    assert.strictEqual(decision.reason, 'disabled');
  });

  it('returns skip/auto_disabled within the self-heal cooldown (probe not yet due)', () => {
    // 5 min after auto-disable: the first self-heal probe (default 1h) is not
    // due yet, so the job stays skipped/auto_disabled but advertises a
    // next_probe_at. (Full self-heal coverage lives in skill-self-heal.test.js.)
    const disabledAt = NOW - 5 * 60000;
    const decision = decideJobDispatch(
      fakeJob({ enabled: 0, paused_reason: 'auto_disabled', paused_at_ms: disabledAt }),
      { now: NOW },
    );
    assert.strictEqual(decision.decision, 'skip');
    assert.strictEqual(decision.reason, 'auto_disabled');
    assert.strictEqual(decision.details.since, disabledAt);
    assert.strictEqual(decision.details.why, 'auto_disabled');
    assert.ok(decision.details.next_probe_at, 'self-heal should schedule a probe');
  });

  it('runs a self-heal probe once the cooldown elapses', () => {
    const decision = decideJobDispatch(
      fakeJob({
        enabled: 0,
        paused_reason: 'auto_disabled',
        paused_at_ms: NOW - (DEFAULT_PROBE_SCHEDULE_MS[0] + 60_000),
        probe_attempts: 0,
      }),
      { now: NOW },
    );
    assert.strictEqual(decision.decision, 'run');
    assert.strictEqual(decision.reason, 'probe');
    assert.strictEqual(decision.trigger, 'probe');
    assert.strictEqual(decision.details.attempt, 1);
  });

  it('stops probing after maxProbeAttempts', () => {
    const decision = decideJobDispatch(
      fakeJob({
        enabled: 0,
        paused_reason: 'auto_disabled',
        paused_at_ms: NOW - 400 * 24 * 60 * 60_000,
        probe_attempts: 3,
      }),
      { now: NOW },
    );
    assert.strictEqual(decision.decision, 'skip');
    assert.strictEqual(decision.reason, 'auto_disabled_exhausted');
  });

  it('returns skip/just_auto_disabled when consecutive failures hit the cap', () => {
    const decision = decideJobDispatch(
      fakeJob({ next_run_at_ms: NOW - 120000, consecutive_failures: 10 }),
      { now: NOW },
    );
    assert.strictEqual(decision.decision, 'skip');
    assert.strictEqual(decision.reason, 'just_auto_disabled');
    assert.strictEqual(decision.details.consecutive_failures, 10);
    assert.strictEqual(decision.details.cap, 10);
  });

  it('returns skip/backed_off when 2+ consecutive failures and within the cooldown', () => {
    // The backoff schedule is table-driven:
    // 2 failures → 30s. Use a 10s-ago last run to stay inside the window.
    const decision = decideJobDispatch(
      fakeJob({
        next_run_at_ms: NOW - 120000,
        consecutive_failures: 2,
        last_run_at_ms: NOW - 10_000,
      }),
      { now: NOW },
    );
    assert.strictEqual(decision.decision, 'skip');
    assert.strictEqual(decision.reason, 'backed_off');
    assert.ok(decision.details.next_allowed_at);
    assert.strictEqual(decision.details.consecutive_failures, 2);
    assert.strictEqual(decision.details.backoff_ms, 30_000);
  });

  it('does not back off after a single failure', () => {
    const decision = decideJobDispatch(
      fakeJob({ next_run_at_ms: NOW - 120000, consecutive_failures: 1, last_run_at_ms: NOW - 60_000 }),
      { now: NOW },
    );
    assert.strictEqual(decision.decision, 'run');
  });

  it('exits backoff after the cooldown elapses', () => {
    // 2 failures, last run 30 minutes ago. Backoff for 2 failures = 30s.
    const decision = decideJobDispatch(
      fakeJob({ next_run_at_ms: NOW - 1800000, consecutive_failures: 2, last_run_at_ms: NOW - 1800000 }),
      { now: NOW },
    );
    assert.strictEqual(decision.decision, 'run');
    assert.strictEqual(decision.reason, 'due');
  });

  it('counts the streak from the consecutive_failures column (3 → 60s backoff)', () => {
    const decision = decideJobDispatch(
      fakeJob({ next_run_at_ms: NOW - 120000, consecutive_failures: 3, last_run_at_ms: NOW - 10_000 }),
      { now: NOW },
    );
    assert.strictEqual(decision.decision, 'skip');
    assert.strictEqual(decision.reason, 'backed_off');
    assert.strictEqual(decision.details.consecutive_failures, 3);
    assert.strictEqual(decision.details.backoff_ms, 60_000);
  });

  it('respects a custom consecutiveFailureCap', () => {
    const decision = decideJobDispatch(
      fakeJob({ next_run_at_ms: NOW - 120000, consecutive_failures: 5 }),
      { now: NOW, consecutiveFailureCap: 5 },
    );
    assert.strictEqual(decision.reason, 'just_auto_disabled');
  });

  it('refuses a trigger_kind outside the closed set (the folded registry switch)', () => {
    // skills/trigger-registry.js's 'webhook' and 'manual' stubs are folded
    // away; jobs.trigger_kind CHECKs once|interval|calendar, so anything else
    // is a row bug rather than a plugin.
    for (const bogus of ['webhook', 'manual', 'event', 'agent', 'unknown']) {
      const decision = decideJobDispatch(fakeJob({ trigger_kind: bogus }), { now: NOW });
      assert.strictEqual(decision.decision, 'skip', bogus);
      assert.strictEqual(decision.reason, 'unknown_trigger', bogus);
      assert.strictEqual(decision.details.trigger_kind, bogus);
    }
    assert.ok(!TRIGGER_KINDS.includes('webhook'));
  });

  it('logs the 5-minute default interval once PER JOB, not once per process', () => {
    // Was once-per-process (a single global flag): the second distinct
    // job's first-ever default-interval application would never warn.
    // Per-job logging (a bounded Set keyed by id/name) means each job's
    // FIRST application warns, and repeats for the SAME job are suppressed.
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = message => warnings.push(String(message));
    try {
      const jobA = fakeJob({ id: 'job-default-a', name: 'default-interval-log-a', trigger_spec: null, next_run_at_ms: NOW + 60000 });
      const jobB = fakeJob({ id: 'job-default-b', name: 'default-interval-log-b', trigger_spec: null, next_run_at_ms: NOW + 60000 });
      decideJobDispatch(jobA, { now: NOW });
      decideJobDispatch(jobA, { now: NOW }); // same job again — suppressed
      decideJobDispatch(jobB, { now: NOW }); // different job — warns
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(
      warnings.filter(message => message.includes('default 5-minute interval')).length,
      2,
    );
    assert.ok(warnings.some(m => m.includes('default-interval-log-a')));
    assert.ok(warnings.some(m => m.includes('default-interval-log-b')));
  });

  it('freezes and covers every dispatch reason returned by representative branches', () => {
    assert.ok(Object.isFrozen(DISPATCH_REASONS));
    const decisions = [
      decideJobDispatch(fakeJob(), { now: NOW }),
      decideJobDispatch(fakeJob({ enabled: 0 }), { now: NOW }),
      decideJobDispatch(fakeJob({ trigger_kind: 'unknown' }), { now: NOW }),
      decideJobDispatch(fakeJob({ next_run_at_ms: NOW + 1000 }), { now: NOW }),
      decideJobDispatch(fakeJob({ next_run_at_ms: NOW - 120000, consecutive_failures: 10 }), { now: NOW }),
      decideJobDispatch(fakeJob({ next_run_at_ms: NOW - 120000, consecutive_failures: 2, last_run_at_ms: NOW - 1000 }), { now: NOW }),
      decideJobDispatch(fakeJob(), { now: NOW, connectionState: 'reconnect_required' }),
      decideJobDispatch(fakeJob(), { now: NOW, connectionState: 'disabled' }),
      decideJobDispatch(fakeJob({ next_run_at_ms: NOW - 1000 }), { now: NOW, connectionState: 'degraded' }),
      decideJobDispatch(fakeJob({ enabled: 0, paused_reason: 'auto_disabled', paused_at_ms: NOW }), { now: NOW }),
      decideJobDispatch(fakeJob({ enabled: 0, paused_reason: 'auto_disabled', paused_at_ms: NOW - 400 * 24 * 3600_000, probe_attempts: 9 }), { now: NOW }),
      decideJobDispatch(fakeJob({ enabled: 0, paused_reason: 'auto_disabled', paused_at_ms: NOW - 400 * 24 * 3600_000 }), { now: NOW }),
      decideJobDispatch(fakeJob({ trigger_spec: 'nonsense' }), { now: NOW }),
    ];
    for (const decision of decisions) {
      assert.ok(
        DISPATCH_REASONS.includes(decision.reason),
        `missing dispatch reason: ${decision.reason}`,
      );
      // Every reason in the frozen list must be reachable — a reason nothing
      // can return is a lie in the UI vocabulary.
    }
    const reached = new Set(decisions.map(d => d.reason));
    for (const reason of DISPATCH_REASONS) {
      assert.ok(reached.has(reason), `frozen reason never produced by a branch: ${reason}`);
    }
  });

  it('does not run a malformed trigger_spec', () => {
    const decision = decideJobDispatch(
      fakeJob({ trigger_spec: '{not valid json', next_run_at_ms: NOW - 600000 }),
      { now: NOW },
    );
    assert.strictEqual(decision.decision, 'skip');
    assert.strictEqual(decision.reason, 'invalid_schedule');
  });

  it('throws if job is null or undefined (programming error)', () => {
    assert.throws(() => decideJobDispatch(null, { now: NOW }));
    assert.throws(() => decideJobDispatch(undefined, { now: NOW }));
  });

  it('treats an empty trigger_spec as the default 5min interval', () => {
    const decision = decideJobDispatch(
      fakeJob({ trigger_spec: '', next_run_at_ms: NOW + 240000 }), // 5min default, 4min out
      { now: NOW },
    );
    assert.strictEqual(decision.decision, 'skip');
    assert.strictEqual(decision.reason, 'not_due');
  });

  describe('connection gate', () => {
    it('skips reconnect_required without recording a failure', () => {
      const decision = decideJobDispatch(
        fakeJob({ next_run_at_ms: NOW - 600000, requires_connection: 'slack' }),
        { now: NOW, connectionState: 'reconnect_required' },
      );
      assert.strictEqual(decision.decision, 'skip');
      assert.strictEqual(decision.reason, 'connection_reconnect_required');
      assert.strictEqual(decision.details.connection_state, 'reconnect_required');
      assert.strictEqual(decision.details.requires_connection, 'slack');
      assert.strictEqual(decision.trigger, undefined, 'a gated skip is not a run');
    });

    it('skips disabled without recording a failure', () => {
      const decision = decideJobDispatch(fakeJob(), { now: NOW, connectionState: 'disabled' });
      assert.strictEqual(decision.decision, 'skip');
      assert.strictEqual(decision.reason, 'connection_disabled');
    });

    it('gates before the trigger grammar, so an unusable connection records nothing', () => {
      const decision = decideJobDispatch(
        fakeJob({ trigger_kind: 'nonsense' }),
        { now: NOW, connectionState: 'reconnect_required' },
      );
      assert.strictEqual(decision.reason, 'connection_reconnect_required');
    });

    it('still runs a degraded connection, labelled connection_degraded', () => {
      const decision = decideJobDispatch(
        fakeJob({ next_run_at_ms: NOW - 1000, requires_connection: 'slack' }),
        { now: NOW, connectionState: 'degraded' },
      );
      assert.strictEqual(decision.decision, 'run');
      assert.strictEqual(decision.reason, 'connection_degraded');
      assert.strictEqual(decision.trigger, 'schedule');
      assert.strictEqual(decision.details.connection_state, 'degraded');
    });

    it('still runs an unknown connection (nothing has probed it yet)', () => {
      const decision = decideJobDispatch(
        fakeJob({ next_run_at_ms: NOW - 1000, requires_connection: 'slack' }),
        { now: NOW, connectionState: 'unknown' },
      );
      assert.strictEqual(decision.decision, 'run');
      assert.strictEqual(decision.reason, 'due');
      assert.strictEqual(decision.details.connection_state, undefined);
    });

    it('defaults to ok when the runner reports nothing', () => {
      const decision = decideJobDispatch(fakeJob({ next_run_at_ms: NOW - 1000 }), { now: NOW });
      assert.strictEqual(decision.decision, 'run');
      assert.strictEqual(decision.reason, 'due');
    });
  });

  describe('catch_up vs schedule', () => {
    it('labels a run inside the threshold as schedule', () => {
      const decision = decideJobDispatch(
        fakeJob({ next_run_at_ms: NOW - CATCH_UP_THRESHOLD_MS }),
        { now: NOW },
      );
      assert.strictEqual(decision.decision, 'run');
      assert.strictEqual(decision.trigger, 'schedule');
    });

    it('labels a run past the threshold as catch_up', () => {
      const decision = decideJobDispatch(
        fakeJob({ next_run_at_ms: NOW - CATCH_UP_THRESHOLD_MS - 1 }),
        { now: NOW },
      );
      assert.strictEqual(decision.decision, 'run');
      assert.strictEqual(decision.trigger, 'catch_up');
      assert.strictEqual(decision.reason, 'due');
    });

    it('never replays a missed interval: the next occurrence is one interval from now', () => {
      const job = fakeJob({ trigger_spec: 'every 30m', next_run_at_ms: NOW - 8 * 3600_000 });
      const decision = decideJobDispatch(job, { now: NOW });
      assert.strictEqual(decision.trigger, 'catch_up');
      // The runner reschedules from `now`, not from the missed occurrence, so
      // eight hours of missed slots collapse into exactly one run.
      assert.strictEqual(nextRunAtMsFor(job, { now: NOW }), NOW + 30 * 60_000);
    });

    it('never replays a missed calendar occurrence: the next one is tomorrow', () => {
      const job = { trigger_kind: 'calendar', trigger_spec: 'daily at 7am' };
      // 07:00 America/Los_Angeles on 2026-07-01 == 14:00Z.
      const afterTodays = nextRunAtMsFor(job, {
        now: Date.parse('2026-07-01T14:00:00Z'),
        timeZone: 'America/Los_Angeles',
      });
      assert.strictEqual(afterTodays, Date.parse('2026-07-02T14:00:00Z'));
    });
  });
});
