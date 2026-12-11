'use strict';
/**
 * String `schedule` parsing for job dispatch.
 *
 * job-dispatch-decision.js's interval check used to read ONLY
 * `config.interval_ms`, so a declaration carrying a string `schedule`
 * silently fell back to a 5-minute default -- regardless of what it actually
 * declared. Consequence: the (since deleted) mcp-scan skill
 * (declared 1h) and a workspace source (declared 30m) ran every ~5-6 minutes,
 * fanning out to MCP endpoints far more often than intended.
 * parseScheduleToIntervalMs() fixes this by parsing `schedule` strings
 * (and keeping numeric `interval_ms` precedence unchanged). The live carrier of
 * a cadence is now a `jobs` row (`trigger_kind: 'interval'` +
 * `trigger_spec`) — a skill row never carries one.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const {
  decideJobDispatch,
  nextRunAtMsFor,
  parseScheduleToIntervalMs,
  MIN_SCHEDULE_INTERVAL_MS,
} = require('../jobs/job-dispatch-decision');
const { deriveTriggerType } = require('../skills/skill-ownership');
const { normalizeSkillSchedule, calendarDue } = require('../skills/skill-schedule');

const NOW = new Date('2026-08-14T12:00:00Z').getTime();

// The bundled-file cadence inventory that used to
// live here is gone — no bundled SKILL.md declares a cadence any more, and
// tests/bundled-skill-hygiene.test.js ("no bundled SKILL.md declares a
// cadence") now asserts that by walking the directory. The pins below keep the
// String grammar and the job-shaped dispatch path honest.
describe('a declared cadence never reaches a skill row', () => {
  it('deriveTriggerType strips a string `schedule` instead of persisting it', () => {
    const { trigger_type, trigger_config } = deriveTriggerType({
      trigger: { type: 'interval', schedule: 'every 30m' },
    });
    assert.strictEqual(trigger_type, 'interval');
    assert.strictEqual(trigger_config, null);
  });

  it('the same declaration still resolves to its cadence on the job-shaped path', () => {
    // A hand-authored job row (`trigger_kind: 'interval'` + `trigger_spec`) is
    // the live carrier of this grammar.
    assert.strictEqual(parseScheduleToIntervalMs({ schedule: 'every 30m' }), 1_800_000);
    assert.strictEqual(parseScheduleToIntervalMs({ schedule: 'daily at 7am' }), 86_400_000);
    assert.strictEqual(parseScheduleToIntervalMs({ schedule: 'weekly Sunday at 8pm' }), 604_800_000);
    assert.strictEqual(parseScheduleToIntervalMs({ interval_ms: 86_400_000 }), 86_400_000);
    assert.strictEqual(parseScheduleToIntervalMs({ interval_seconds: 604800 }), 604_800_000);
  });
});

describe('parseScheduleToIntervalMs unit table', () => {
  const cases = [
    ['every 30s', 30_000],
    ['every 30 s', 30_000],
    ['every 5m', 300_000],
    ['every 5 minutes', 300_000],
    ['every 1h', 3_600_000],
    ['every 2 hours', 7_200_000],
    ['every 1.5h', 5_400_000], // fractional -- no bundled skill uses this, but the grammar allows it
    ['every 1 day', 86_400_000],
    ['EVERY 1H', 3_600_000], // case-insensitive
    ['daily', 86_400_000],
    ['DAILY', 86_400_000],
    ['daily at 7am', 86_400_000], // real bundled shape (morning-briefing)
    ['hourly', 3_600_000],
    ['weekly', 604_800_000],
    ['weekly Sunday at 8pm', 604_800_000], // real bundled shape (weekly-reflection)
    ['garbage', null],
    ['every', null],
    ['every 5 fortnights', null],
    ['', null],
    ['   ', null],
  ];
  for (const [schedule, expected] of cases) {
    it(`"${schedule}" -> ${expected}`, () => {
      assert.strictEqual(parseScheduleToIntervalMs({ schedule }), expected);
    });
  }

  it('interval_ms takes precedence over schedule when both present', () => {
    assert.strictEqual(
      parseScheduleToIntervalMs({ interval_ms: 12345, schedule: 'every 1h' }),
      12345,
    );
  });

  it('parses positive finite interval_seconds as milliseconds after interval_ms precedence', () => {
    assert.strictEqual(parseScheduleToIntervalMs({ interval_seconds: 604800 }), 604_800_000);
    assert.strictEqual(parseScheduleToIntervalMs({ interval_seconds: '604800' }), 604_800_000);
    assert.strictEqual(parseScheduleToIntervalMs({ interval_seconds: 1 }), MIN_SCHEDULE_INTERVAL_MS);
    assert.strictEqual(
      parseScheduleToIntervalMs({ interval_ms: 12_345, interval_seconds: 604800, schedule: 'every 1h' }),
      12_345,
    );
  });

  it('rejects invalid interval_seconds without creating a hot-loop interval', () => {
    for (const seconds of [0, -1, 'bogus', Infinity, 'Infinity', 1e308]) {
      assert.strictEqual(parseScheduleToIntervalMs({ interval_seconds: seconds }), null, String(seconds));
    }
    assert.strictEqual(
      parseScheduleToIntervalMs({ interval_seconds: 0, schedule: 'every 1h' }),
      3_600_000,
    );
  });

  it('non-numeric / non-positive interval_ms falls through to schedule parsing', () => {
    assert.strictEqual(parseScheduleToIntervalMs({ interval_ms: 0, schedule: 'every 1h' }), 3_600_000);
    assert.strictEqual(parseScheduleToIntervalMs({ interval_ms: -5, schedule: 'every 1h' }), 3_600_000);
    assert.strictEqual(parseScheduleToIntervalMs({ interval_ms: 'bogus', schedule: 'every 1h' }), 3_600_000);
  });

  it('clamps below-floor "every N unit" schedules to MIN_SCHEDULE_INTERVAL_MS', () => {
    assert.strictEqual(MIN_SCHEDULE_INTERVAL_MS, 30_000);
    assert.strictEqual(parseScheduleToIntervalMs({ schedule: 'every 1s' }), 30_000);
    assert.strictEqual(parseScheduleToIntervalMs({ schedule: 'every 5s' }), 30_000);
  });

  it('null/undefined config returns null', () => {
    assert.strictEqual(parseScheduleToIntervalMs(null), null);
    assert.strictEqual(parseScheduleToIntervalMs(undefined), null);
    assert.strictEqual(parseScheduleToIntervalMs({}), null);
  });
});

describe('normalized schedule admission and calendar calculation', () => {
  it('normalizes equivalent numeric interval declarations and rejects contradictory explicit fields', () => {
    assert.deepStrictEqual(
      normalizeSkillSchedule({ interval_ms: 604_800_000, interval_seconds: '604800' }),
      { kind: 'interval', intervalMs: 604_800_000 },
    );
    assert.strictEqual(normalizeSkillSchedule({ interval_ms: 60_000, schedule: 'daily' }).reason, 'conflicting_schedule');
    assert.strictEqual(normalizeSkillSchedule({ interval_seconds: 0 }).reason, 'invalid_interval');
  });

  it('calculates a configured calendar occurrence without firing before its local wall time', () => {
    const schedule = normalizeSkillSchedule({ schedule: 'daily at 7am' }, { timeZone: 'America/Los_Angeles' });
    assert.deepStrictEqual(schedule, {
      kind: 'calendar', expression: 'daily at 07:00', timeZone: 'America/Los_Angeles',
    });
    const before = calendarDue(schedule, {
      now: Date.parse('2026-01-15T14:30:00Z'), // 06:30 PST
      lastRun: null,
    });
    assert.strictEqual(before.due, false);
    const after = calendarDue(schedule, {
      now: Date.parse('2026-01-15T15:30:00Z'), // 07:30 PST
      lastRun: null,
    });
    assert.strictEqual(after.due, true);
  });

  it('handles DST gaps and fall-back once per local date', () => {
    const spring = normalizeSkillSchedule({ schedule: 'daily at 2:30am' }, { timeZone: 'America/New_York' });
    const skipped = calendarDue(spring, { now: Date.parse('2026-03-08T08:00:00Z'), lastRun: null });
    assert.strictEqual(skipped.due, false);
    assert.strictEqual(skipped.nextDueAt, Date.parse('2026-03-09T06:30:00Z'));
    const fall = normalizeSkillSchedule({ schedule: 'daily at 1:30am' }, { timeZone: 'America/New_York' });
    assert.strictEqual(calendarDue(fall, { now: Date.parse('2026-11-01T05:30:00Z'), lastRun: null }).due, true);
    const repeat = calendarDue(fall, { now: Date.parse('2026-11-01T06:30:00Z'), lastRun: Date.parse('2026-11-01T05:30:00Z') });
    assert.strictEqual(repeat.due, false);
    assert.strictEqual(repeat.nextDueAt, Date.parse('2026-11-02T06:30:00Z'));
    assert.ok(repeat.remainingMs > 0);
  });

  it('returns a future weekly occurrence instead of null', () => {
    const weekly = normalizeSkillSchedule({ schedule: 'weekly Sunday at 8pm' }, { timeZone: 'America/Los_Angeles' });
    const result = calendarDue(weekly, { now: Date.parse('2026-01-10T20:00:00Z'), lastRun: null });
    assert.strictEqual(result.due, false);
    assert.strictEqual(result.nextDueAt, Date.parse('2026-01-12T04:00:00Z'));
  });

  it('rejects invalid zones and unknown schedule suffixes visibly', () => {
    assert.strictEqual(normalizeSkillSchedule({ schedule: 'daily at 7am later' }, { timeZone: 'UTC' }).kind, 'invalid');
    assert.strictEqual(normalizeSkillSchedule({ schedule: 'daily at 7am' }, { timeZone: 'No/Such_Zone' }).reason, 'invalid_timezone');
  });

  it('rejects non-numeric raw values and contradictory canonical records', () => {
    for (const config of [
      { interval_seconds: true },
      { interval_ms: [60_000] },
      { kind: 'calendar', expression: 'daily at 7am', timeZone: 'Mars/Claw' },
      { kind: 'calendar', expression: 'hourly', timeZone: 'UTC' },
      { kind: 'interval', intervalMs: 3_600_000, schedule: 'every 5m' },
      { kind: 'unknown' },
      { schedule: 'every 0s' },
    ]) assert.strictEqual(normalizeSkillSchedule(config).kind, 'invalid');
  });

  it('accepts a valid canonical interval idempotently', () => {
    const canonical = { kind: 'interval', intervalMs: 3_600_000 };
    assert.deepStrictEqual(normalizeSkillSchedule(canonical), canonical);
    assert.deepStrictEqual(normalizeSkillSchedule(normalizeSkillSchedule(canonical)), canonical);
  });
});

describe('decideJobDispatch integration with a string `schedule`', () => {
  // The due gate is jobs.next_run_at_ms — the materialized next
  // occurrence the store writes from the row's own declaration — so the fixture
  // materializes it with nextRunAtMsFor() exactly as job-store.js does. That is
  // what keeps the regression pinned: a "every 1h" declaration must yield
  // an hour, not the 5-minute fallback.
  function fakeHourlyJob(lastRunAgoMs) {
    const lastRunAt = NOW - lastRunAgoMs;
    return {
      id: 'job-hourly-string-schedule',
      name: 'hourly-string-schedule',
      enabled: 1,
      paused_reason: null,
      paused_at_ms: null,
      consecutive_failures: 0,
      probe_attempts: 0,
      last_probe_at_ms: null,
      trigger_kind: 'interval',
      trigger_spec: 'every 1h',
      last_run_at_ms: lastRunAt,
      next_run_at_ms: nextRunAtMsFor(
        { trigger_kind: 'interval', trigger_spec: 'every 1h' },
        { now: lastRunAt },
      ),
    };
  }

  it('a job declaring "every 1h" is NOT due 10 minutes after its last run', () => {
    // Pre-change this wrongly ran (fell back to the 5-minute default,
    // and 10min > 5min). Post-change it correctly waits for the full hour.
    const decision = decideJobDispatch(fakeHourlyJob(10 * 60_000), { now: NOW });
    assert.strictEqual(decision.decision, 'skip');
    assert.strictEqual(decision.reason, 'not_due');
    assert.strictEqual(decision.details.interval_ms, 3_600_000);
  });

  it('a job declaring "every 1h" IS due 61 minutes after its last run', () => {
    const decision = decideJobDispatch(fakeHourlyJob(61 * 60_000), { now: NOW });
    assert.strictEqual(decision.decision, 'run');
    assert.strictEqual(decision.reason, 'due');
  });

  it('a job declaring "every 1h" is still NOT due 59 minutes after its last run', () => {
    const decision = decideJobDispatch(fakeHourlyJob(59 * 60_000), { now: NOW });
    assert.strictEqual(decision.decision, 'skip');
    assert.strictEqual(decision.reason, 'not_due');
  });
});

describe('logDefaultIntervalOnce is per-job, not per-process', () => {
  function fakeLegacyJob(id, name) {
    return {
      id,
      name,
      enabled: 1,
      paused_reason: null,
      paused_at_ms: null,
      consecutive_failures: 0,
      probe_attempts: 0,
      last_probe_at_ms: null,
      trigger_kind: 'interval',
      trigger_spec: null,
      next_run_at_ms: NOW - 60_000,
      last_run_at_ms: null,
    };
  }

  it('two distinct jobs each warn once; the same job run twice warns only once', () => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = message => warnings.push(String(message));
    try {
      decideJobDispatch(fakeLegacyJob('sched-warn-a', 'sched-warn-a'), { now: NOW });
      decideJobDispatch(fakeLegacyJob('sched-warn-a', 'sched-warn-a'), { now: NOW }); // repeat, same job
      decideJobDispatch(fakeLegacyJob('sched-warn-b', 'sched-warn-b'), { now: NOW }); // different job
    } finally {
      console.warn = originalWarn;
    }
    const relevant = warnings.filter(m => m.includes('default 5-minute interval'));
    assert.strictEqual(relevant.length, 2);
    assert.ok(relevant.some(m => m.includes('sched-warn-a')));
    assert.ok(relevant.some(m => m.includes('sched-warn-b')));
  });
});
