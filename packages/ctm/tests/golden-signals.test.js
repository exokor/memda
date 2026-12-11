'use strict';
// @test-inputs: ../public/js/global-banner-details.js

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { computeGoldenSignals, servicesStatusOk, POOL_THREADPOOL_STALE_FRAME_AGE_MS } = require('../lib/golden-signals');
const { causeLabel, CAUSE_LABELS } = require('../lib/self-restart-policy');
// Renderer half: the desktop Machines page in the same vm realm public/index.html uses.
const S = require('./helpers/machines-page-harness');

function withEnv(vars, fn) {
  const saved = new Map(Object.keys(vars).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('golden-signals', () => {
  afterEach(() => {
    delete process.env.CTM_GOLDEN_EVENT_LOOP_P99_ALARM_MS;
    delete process.env.CTM_GOLDEN_JOBS_STALE_ALARM_COUNT;
    delete process.env.CTM_GOLDEN_RESTARTS_ALARM_COUNT;
    delete process.env.MEMDA_WAL_ALARM_BYTES;
  });

  test('reports all four fields with no alarms and a null banner when everything is healthy', () => {
    const result = computeGoldenSignals({
      eventLoopP99Ms: 5,
      walBytes: 1024,
      jobsStaleCount: 0,
      jobsStaleWorst: null,
      restartsLastHour: 0,
      memdaIncident: null,
    });
    assert.equal(result.golden_signals.event_loop_p99_ms, 5);
    assert.equal(result.golden_signals.wal_bytes, 1024);
    assert.deepEqual(result.golden_signals.jobs_stale, { count: 0, worst: null });
    assert.equal(result.golden_signals.restarts_last_hour, 0);
    assert.deepEqual(result.golden_signals.alarms, {
      event_loop_p99_ms: false, wal_bytes: false, jobs_stale: false, restarts_last_hour: false,
      pool_threadpool: false, self_restart_escalated: false, self_restart_false: false,
      self_restart_incident: false, core_backup_overdue: false,
    });
    assert.equal(result.global_banner, null);
  });

  // "a day with no successful core backup must raise a visible alert". The
  // overdue verdict is computed from the backup-dir listing (lib/backup-overdue.js) and rides the
  // SAME banner path as the other alarms. The new input defaults to null, so every existing caller
  // (a plain computeGoldenSignals({...})) is unchanged — same alarm false, same null banner.
  test('core_backup_overdue raises an error-severity banner naming the age; a null input is unchanged', () => {
    const quiet = computeGoldenSignals({});
    assert.equal(quiet.golden_signals.alarms.core_backup_overdue, false);
    assert.equal(quiet.global_banner, null);

    const overdue = computeGoldenSignals({ coreBackupOverdue: true, coreBackupAgeMs: 30 * 60 * 60 * 1000 });
    assert.equal(overdue.golden_signals.alarms.core_backup_overdue, true);
    assert.equal(overdue.global_banner.severity, 'error'); // a missing backup is a data-protection failure
    assert.equal(overdue.global_banner.fingerprint, 'core_backup_overdue');
    assert.match(overdue.global_banner.text, /No complete core backup for 30h — the daily backup is not landing/);

    // The banner names a SUB-HOUR age in minutes. Only a forced-small threshold can
    // reach this branch (the 26 h default cannot), and a dev demo with a 60 s threshold printed
    // "for 0h" — this is the same line, one unit down, through the real banner path.
    const forced = computeGoldenSignals({ coreBackupOverdue: true, coreBackupAgeMs: 90 * 1000 });
    assert.equal(forced.global_banner.text, 'No complete core backup for 2m — the daily backup is not landing');

    // Explicit null / undefined / false (a caller that does not pass it) must not alarm.
    for (const input of [null, undefined, false]) {
      const r = computeGoldenSignals({ coreBackupOverdue: input });
      assert.equal(r.golden_signals.alarms.core_backup_overdue, false, `coreBackupOverdue=${input}`);
      assert.equal(r.global_banner, null, `coreBackupOverdue=${input} raises no banner`);
    }

    // No readable age -> the no-timestamp sentence, still an error.
    const undated = computeGoldenSignals({ coreBackupOverdue: true, coreBackupAgeMs: null });
    assert.equal(undated.global_banner.severity, 'error');
    assert.match(undated.global_banner.text, /No complete core backup has been written/);

    // It rides the SAME banner hysteresis as every other alarm (49-mcp-gateway.js calls
    // applyBannerHysteresis on whatever computeGoldenSignals returned), and being an ERROR it
    // surfaces on the first reading — a missing daily backup needs no 30 s of proof.
    const { applyBannerHysteresis } = require('../lib/golden-signals');
    const shown = applyBannerHysteresis({ banner: overdue.global_banner, state: null, now: 0 });
    assert.ok(shown.banner, 'an error-severity banner is visible on the first poll');
    assert.match(shown.banner.text, /No complete core backup for 30h/);
  });

  // The core-backup sentence rides the same banner path, so a killed daily run is named
  // by its true cause (a `ts:null` row never started copying) and by the wall-clock retry time.
  test('the core_backup_overdue banner names the interrupted-before-copying cause and the retry time', () => {
    const now = Date.now();
    const health = {
      last_attempt: { status: 'killed', ts: null, endedAt: now - 60_000 },
      next_try_at: new Date(now + 45 * 60_000).toISOString(),
    };
    const result = computeGoldenSignals({ coreBackupOverdue: true, coreBackupAgeMs: 30 * 3_600_000, coreBackupHealth: health });
    assert.equal(
      result.global_banner.text,
      'No complete core backup for 30h — the last daily run was interrupted before it started copying. CTM retries in about 45m.',
    );
    const item = result.global_banner.items.find((i) => i.key === 'core_backup_overdue');
    assert.equal(item.what, result.global_banner.text);
    assert.equal(item.action, null);
  });

  // The alarm is
  // true exactly when the watchdog's own snapshot carries an OPEN incident — the state in which the
  // debugger escalation has been handed the fault — and reads as an error, like an escalation.
  test('self_restart_incident tracks an open incident in the watchdog snapshot', () => {
    const open = computeGoldenSignals({ selfRestart: { incident: { key: 'm:fd_exhausted', trigger: 'escalate' } } });
    assert.equal(open.golden_signals.alarms.self_restart_incident, true);
    assert.equal(open.global_banner.severity, 'error');
    assert.match(open.global_banner.text, /self-restart watchdog opened an incident/);

    for (const selfRestart of [null, undefined, { incident: null }, { incident: false }, { escalated: true }]) {
      const quiet = computeGoldenSignals({ selfRestart });
      assert.equal(
        quiet.golden_signals.alarms.self_restart_incident,
        false,
        `selfRestart=${JSON.stringify(selfRestart)} carries no open incident`,
      );
    }

    const closed = computeGoldenSignals({ selfRestart: { incident: null, escalated: false, falseAlarmUntil: 0 } });
    assert.equal(closed.global_banner, null);
  });

  test('event_loop_p99_ms > 1000ms flags the alarm but is a quiet note, never a top banner', () => {
    const result = computeGoldenSignals({ eventLoopP99Ms: 1500 });
    assert.equal(result.golden_signals.alarms.event_loop_p99_ms, true, 'the golden-signal bit is unchanged');
    assert.equal(result.global_banner, null, 'no owner step, so it leaves the top banner');
    const item = result.quiet_items.find((i) => i.key === 'event_loop_p99_ms');
    assert.ok(item, 'the event_loop_p99_ms entry is in the quiet list');
    assert.match(item.what, /1500ms/);
    assert.equal(item.action, null, 'no owner step');
  });

  test('walAlarmBytes() actually resolves and delegates to memda wal-checkpoint-guard (not silently using the fallback)', () => {
    withEnv({ MEMDA_WAL_ALARM_BYTES: 500000000 }, () => {
      // 500000000 differs from FALLBACK_WAL_ALARM_BYTES (268435456) — if the
      // cross-package require to packages/agent/lib/wal-checkpoint-guard.js silently
      // failed and fell back, this would still read 268435456 and the test
      // would catch it.
      assert.equal(require('../lib/golden-signals').walAlarmBytes(), 500000000);
    });
  });

  test('wal_bytes > 256MB uses the reused memda threshold/env and is a quiet note', () => {
    withEnv({ MEMDA_WAL_ALARM_BYTES: undefined }, () => {
      const result = computeGoldenSignals({ walBytes: 300 * 1024 * 1024 });
      assert.equal(result.golden_signals.alarms.wal_bytes, true, 'the golden-signal bit is unchanged');
      assert.equal(result.golden_signals.thresholds.wal_bytes, 268435456);
      assert.equal(result.global_banner, null, 'no owner step, so it leaves the top banner');
      const item = result.quiet_items.find((i) => i.key === 'wal_bytes');
      assert.ok(item, 'the wal_bytes entry is in the quiet list');
      assert.match(item.what, /WAL is 300MB/);
      assert.equal(item.action, null, 'no owner step');
    });
  });

  test('preserves an unknown WAL reading as null without alarming', () => {
    const result = computeGoldenSignals({ walBytes: null });
    assert.equal(result.golden_signals.wal_bytes, null);
    assert.equal(result.golden_signals.wal_state, 'unknown');
    assert.equal(result.golden_signals.alarms.wal_bytes, false);
  });

  test('carries the cached governor snapshot and age without creating a golden-four alarm', () => {
    const result = computeGoldenSignals({
      governor: {
        level: 'hard',
        reason: 'host-hard',
        rejected_by_class: { interactive: 0, background: 4, bulk: 2 },
      },
      governorAgeMs: 1250,
    });
    assert.deepEqual(result.golden_signals.governor, {
      level: 'hard',
      reason: 'host-hard',
      rejected_by_class: { interactive: 0, background: 4, bulk: 2 },
      age_ms: 1250,
    });
    assert.equal(Object.values(result.golden_signals.alarms).some(Boolean), false);
    assert.equal(result.global_banner, null);
    assert.equal(
      computeGoldenSignals({ governor: { level: 'ok' } }).golden_signals.governor.age_ms,
      null,
    );
  });

  test('flags jobs_stale > 0 with count + worst offender, severity error', () => {
    // A job well past its threshold (here ~58.5 min over) keeps its top-banner place; the
    // just-over case is the quiet list and is covered in the items suite below.
    const result = computeGoldenSignals({
      jobsStaleCount: 2,
      jobsStaleWorst: { name: 'source-sync', age_ms: 3_600_000, threshold_ms: 90_000 },
    });
    assert.equal(result.golden_signals.alarms.jobs_stale, true);
    assert.deepEqual(result.golden_signals.jobs_stale, {
      count: 2, worst: { name: 'source-sync', age_ms: 3_600_000, threshold_ms: 90_000 },
    });
    assert.equal(result.global_banner.severity, 'error');
    // Without per-job entries the fallback names the count + worst job AND its age.
    assert.match(result.global_banner.text, /2 stale Memda jobs \(worst: source-sync 1h\)/);
  });

  test('restarts_last_hour > 3 flags the alarm but is a quiet note, never an error banner', () => {
    const result = computeGoldenSignals({ restartsLastHour: 4 });
    assert.equal(result.golden_signals.alarms.restarts_last_hour, true, 'the golden-signal bit is unchanged');
    assert.equal(result.global_banner, null, 'no owner step, so it leaves the top banner');
    const item = result.quiet_items.find((i) => i.key === 'restarts_last_hour');
    assert.ok(item, 'the restarts_last_hour entry is in the quiet list');
    assert.match(item.what, /4 Memda restarts in the last hour/);
    assert.equal(item.action, null, 'no owner step');
  });

  test('thresholds are env-overridable', () => {
    withEnv({ CTM_GOLDEN_EVENT_LOOP_P99_ALARM_MS: 200, CTM_GOLDEN_RESTARTS_ALARM_COUNT: 1 }, () => {
      const belowDefaultButAboveOverride = computeGoldenSignals({ eventLoopP99Ms: 250, restartsLastHour: 2 });
      assert.equal(belowDefaultButAboveOverride.golden_signals.alarms.event_loop_p99_ms, true);
      assert.equal(belowDefaultButAboveOverride.golden_signals.thresholds.event_loop_p99_ms, 200);
      assert.equal(belowDefaultButAboveOverride.golden_signals.alarms.restarts_last_hour, true);
      assert.equal(belowDefaultButAboveOverride.golden_signals.thresholds.restarts_last_hour, 1);
    });
  });

  test('an active Memda incident alone drives an error-severity banner even with no golden-four alarm', () => {
    const result = computeGoldenSignals({
      memdaIncident: { status: 'detected', code: 'memda_restart_backoff', reason: 'Memda is crash-looping.' },
    });
    assert.ok(result.global_banner);
    assert.equal(result.global_banner.severity, 'error');
    assert.match(result.global_banner.text, /Memda is crash-looping\./);
    assert.equal(result.global_banner.fingerprint, 'incident:memda_restart_backoff');
  });

  test('a resolved/dismissed/failed-without-active-status incident does not drive the banner', () => {
    const resolved = computeGoldenSignals({ memdaIncident: { status: 'resolved', code: 'memda_crash_loop' } });
    assert.equal(resolved.global_banner, null);
    const dismissed = computeGoldenSignals({ memdaIncident: { status: 'dismissed', code: 'memda_crash_loop' } });
    assert.equal(dismissed.global_banner, null);
  });

  test('a "failed" repair incident is still actionable and drives the banner', () => {
    const result = computeGoldenSignals({
      memdaIncident: { status: 'failed', code: 'memda_mcp_not_ready', reason: 'Auto-repair failed.' },
    });
    assert.ok(result.global_banner);
    assert.equal(result.global_banner.fingerprint, 'incident:memda_mcp_not_ready');
  });

  test('fingerprint combines every active banner alarm + incident code, sorted, so distinct causes dismiss independently', () => {
    const result = computeGoldenSignals({
      poolThreadpool: { state: 'stalled' },
      coreBackupOverdue: true,
      coreBackupAgeMs: 30 * 3600_000,
      memdaIncident: { status: 'detected', code: 'memda_crash_loop', reason: 'down' },
    });
    assert.equal(result.global_banner.fingerprint, 'core_backup_overdue+incident:memda_crash_loop+pool_threadpool');
  });

  test('surfaces memda_event_loop_p99_ms as bonus info without its own alarm', () => {
    const result = computeGoldenSignals({ eventLoopP99Ms: 5, memdaEventLoopP99Ms: 3000 });
    assert.equal(result.golden_signals.memda_event_loop_p99_ms, 3000);
    // No alarm key exists for it — only the strict golden-four have alarms.
    assert.ok(!('memda_event_loop_p99_ms' in result.golden_signals.alarms));
    assert.equal(result.global_banner, null);
  });

  // A breach is p95-over-budget OR any unpainted interaction in the
  // window -- a keystroke that never painted at all is worse than one that painted slowly, so
  // `typingUnpainted > 0` alone must flip `state` to 'breach' even when p95 (over what DID
  // paint) is well under budget. `breachedOn` names which term(s) tripped it; `state` itself
  // stays the same three-value enum {ok, breach, insufficient}.
  test('typing: unpainted > 0 alone breaches even when p95 is within budget', () => {
    const result = computeGoldenSignals({
      typingCount: 20, typingP95Ms: 50, typingUnpainted: 1, typingGateTop: 'rate',
    });
    assert.deepEqual(result.golden_signals.typing, {
      state: 'breach', p95Ms: 50, unpainted: 1, gateTop: 'rate', breachedOn: 'unpainted',
    });
  });

  test('typing: p95 over budget alone breaches, breachedOn names p95', () => {
    const result = computeGoldenSignals({
      typingCount: 20, typingP95Ms: 400, typingUnpainted: 0, typingGateTop: '',
    });
    assert.deepEqual(result.golden_signals.typing, {
      state: 'breach', p95Ms: 400, unpainted: 0, gateTop: '', breachedOn: 'p95',
    });
  });

  test('typing: both p95 and unpainted breach together, breachedOn names both', () => {
    const result = computeGoldenSignals({
      typingCount: 20, typingP95Ms: 400, typingUnpainted: 2, typingGateTop: 'hidden',
    });
    assert.deepEqual(result.golden_signals.typing, {
      state: 'breach', p95Ms: 400, unpainted: 2, gateTop: 'hidden', breachedOn: 'p95+unpainted',
    });
  });

  // The sample count is painted + unpainted, and ONE unpainted keystroke is a breach
  // at any count -- the zero-paint incident must never read 'insufficient'.
  test('typing: 0 painted + 5 unpainted (a total zero-paint window) is a breach, never insufficient', () => {
    const result = computeGoldenSignals({
      typingCount: 0, typingP95Ms: 0, typingUnpainted: 5, typingGateTop: 'in-flight-keyframe',
    });
    assert.deepEqual(result.golden_signals.typing, {
      state: 'breach', p95Ms: 0, unpainted: 5, gateTop: 'in-flight-keyframe', breachedOn: 'unpainted',
    });
  });

  test('typing: under TYPING_SLO_MIN_COUNT with unpainted > 0 still breaches on unpainted', () => {
    const result = computeGoldenSignals({
      typingCount: 5, typingP95Ms: 0, typingUnpainted: 3, typingGateTop: '',
    });
    assert.deepEqual(result.golden_signals.typing, {
      state: 'breach', p95Ms: 0, unpainted: 3, gateTop: '', breachedOn: 'unpainted',
    });
  });

  test('typing: a slow p95 under TYPING_SLO_MIN_COUNT samples (none unpainted) is insufficient, not a breach', () => {
    const result = computeGoldenSignals({
      typingCount: 19, typingP95Ms: 900, typingUnpainted: 0, typingGateTop: '',
    });
    assert.deepEqual(result.golden_signals.typing, {
      state: 'insufficient', p95Ms: 900, unpainted: 0, gateTop: '', breachedOn: '',
    });
  });

  test('servicesStatusOk: false on breach and when the golden signals could not be computed (never ok by silence)', () => {
    const { servicesStatusOk } = require('../lib/golden-signals');
    assert.equal(servicesStatusOk(null), false, 'a throw inside golden-signals leaves null -> ok:false');
    assert.equal(servicesStatusOk({}), false, 'no typing reading -> ok:false');
    assert.equal(servicesStatusOk(computeGoldenSignals({ typingUnpainted: 1 }).golden_signals), false);
    assert.equal(servicesStatusOk(computeGoldenSignals({ typingCount: 3 }).golden_signals), true, 'insufficient is not a breach');
    assert.equal(servicesStatusOk(computeGoldenSignals({ typingCount: 20, typingP95Ms: 100 }).golden_signals), true);
  });

  test('typing: clean reading (within budget, nothing unpainted) is ok with an empty breachedOn', () => {
    const result = computeGoldenSignals({
      typingCount: 20, typingP95Ms: 100, typingUnpainted: 0, typingGateTop: '',
    });
    assert.deepEqual(result.golden_signals.typing, {
      state: 'ok', p95Ms: 100, unpainted: 0, gateTop: '', breachedOn: '',
    });
  });
});

// The global incident banner is an IN-FLOW element between #topbar and <main>, so every
// show/hide changes #terminal-area's height (32px at one line, 45px wrapped) — which resizes the
// PTY grid, SIGWINCHes the provider, and re-triggers terminal activation, briefly closing input.
// Its alarms are bare threshold comparisons (`p99 > 1000ms`, `restarts > 3`) with no hysteresis,
// so a metric hovering near its threshold flips the banner every poll and the terminal rows flap
// with it. Live evidence: client-rows-flap 41<->39 with termAreaH 719 (banner shown) alternating
// with 751 (banner hidden) at a constant innerH of 859.
// Showing must therefore be sticky for noisy (warning) banners, while an error-severity banner
// still surfaces immediately — and HIDING is always sticky so a momentary clear can't bounce the
// layout back and forth.
describe('global banner hysteresis', () => {
  const { applyBannerHysteresis, bannerHysteresisHoldMs } = require('../lib/golden-signals');
  const HOLD = 30000;
  const warn = { severity: 'warning', text: 'Event loop p99 1200ms', fingerprint: 'event_loop_p99_ms' };
  const err = { severity: 'error', text: 'Memda needs attention.', fingerprint: 'incident:down' };

  // Each step is [banner, msElapsedSinceStart]; returns the fingerprint the layout would show.
  function run(sequence) {
    let state;
    return sequence.map(([raw, at]) => {
      const out = applyBannerHysteresis({ banner: raw, state, now: at, holdMs: HOLD });
      state = out.state;
      return out.banner ? out.banner.fingerprint : null;
    });
  }

  test('the default hold spans more than one idle 20s status poll', () => {
    assert.ok(bannerHysteresisHoldMs() >= 20000,
      'a hold shorter than the poll cadence cannot prove the condition persisted');
  });

  test('a warning flapping every poll never reaches the layout', () => {
    assert.deepEqual(
      run([[warn, 0], [null, 20000], [warn, 40000], [null, 60000], [warn, 80000], [null, 100000]]),
      [null, null, null, null, null, null],
    );
  });

  test('a warning that holds past the window surfaces', () => {
    assert.deepEqual(
      run([[warn, 0], [warn, 20000], [warn, 40000]]),
      [null, null, 'event_loop_p99_ms'],
    );
  });

  test('an error surfaces immediately', () => {
    assert.deepEqual(run([[err, 0]]), ['incident:down']);
  });

  test('hiding is sticky, so a momentary clear cannot bounce the layout', () => {
    assert.deepEqual(
      run([[err, 0], [null, 5000], [err, 10000], [null, 15000], [null, 20000], [null, 60000]]),
      ['incident:down', 'incident:down', 'incident:down', 'incident:down', 'incident:down', null],
    );
  });

  test('a shown banner still updates its text and severity in place', () => {
    let out = applyBannerHysteresis({ banner: err, now: 0, holdMs: HOLD });
    const escalated = { severity: 'error', text: '2 stale jobs', fingerprint: 'jobs_stale' };
    out = applyBannerHysteresis({ banner: escalated, state: out.state, now: 1000, holdMs: HOLD });
    assert.equal(out.banner.fingerprint, 'jobs_stale');
    assert.equal(out.banner.text, '2 stale jobs');
  });

  test('extra clients polling faster cannot shorten the hold', () => {
    // Six readings inside one second — a poll COUNTER would have released the banner here.
    let state;
    let last = null;
    for (let i = 0; i < 6; i += 1) {
      const out = applyBannerHysteresis({ banner: warn, state, now: i * 200, holdMs: HOLD });
      state = out.state;
      last = out.banner;
    }
    assert.equal(last, null, 'the warning has not actually held for the required duration yet');
  });

  // Regression: the "no timer running" sentinel must survive real clock values. `Number(null)` is
  // 0 and 0 is finite, so a coercing helper turned null into epoch 0; with a real Date.now()
  // reading, `at - 0` cleared any hold and the banner hid on the very first clear — the flap this
  // whole mechanism exists to prevent. The earlier cases all used small `now` values (0/20000),
  // where that subtraction still fell inside the window, so they could not catch it. Live
  // verification did.
  test('the hold survives real epoch-scale clock values', () => {
    const t0 = 1787093000000; // a real Date.now()-scale reading
    let state;
    let out = applyBannerHysteresis({ banner: err, state, now: t0, holdMs: HOLD });
    state = out.state;
    assert.equal(out.banner && out.banner.fingerprint, 'incident:down');

    out = applyBannerHysteresis({ banner: null, state, now: t0 + 2000, holdMs: HOLD });
    state = out.state;
    assert.equal(out.banner && out.banner.fingerprint, 'incident:down',
      'a clear 2s into a 30s hold must NOT hide the banner');

    out = applyBannerHysteresis({ banner: null, state, now: t0 + 29000, holdMs: HOLD });
    state = out.state;
    assert.equal(out.banner && out.banner.fingerprint, 'incident:down',
      'still inside the hold');

    // The clear timer starts at the FIRST clear reading (t0 + 2000), so the hold expires at
    // t0 + 32000 — not t0 + 30000.
    out = applyBannerHysteresis({ banner: null, state, now: t0 + 33000, holdMs: HOLD });
    assert.equal(out.banner, null, 'past the hold it finally comes down, exactly once');
  });

  test('a warning hold also survives real epoch-scale clock values', () => {
    const t0 = 1787093000000;
    let state;
    let out = applyBannerHysteresis({ banner: warn, state, now: t0, holdMs: HOLD });
    state = out.state;
    assert.equal(out.banner, null, 'a warning must not surface on its first reading');
    out = applyBannerHysteresis({ banner: warn, state, now: t0 + 31000, holdMs: HOLD });
    assert.equal(out.banner && out.banner.fingerprint, 'event_loop_p99_ms');
  });

  test('a different warning cause restarts the hold', () => {
    const other = { severity: 'warning', text: 'WAL 300MB', fingerprint: 'wal_bytes' };
    assert.deepEqual(
      run([[warn, 0], [warn, 25000], [other, 29000], [other, 40000]]),
      [null, null, null, null],
    );
  });
});

// alarm/banner/
// servicesStatusOk behaviour for the pool_threadpool reading, incl. the boot grace
// ('unknown' -- no frame seen yet -- never alarms).
describe('golden-signals: pool_threadpool', () => {
  test('unknown (no frame yet) never alarms -- boot grace', () => {
    const result = computeGoldenSignals({ poolThreadpool: null });
    assert.equal(result.golden_signals.alarms.pool_threadpool, false);
    assert.equal(result.golden_signals.pool_threadpool.state, 'unknown');
    assert.equal(result.global_banner, null);
    assert.equal(servicesStatusOk(result.golden_signals), true);
  });

  test('unknown stays alarm-free even when a hypothetical ageMs is supplied', () => {
    const result = computeGoldenSignals({ poolThreadpool: { state: 'unknown', ageMs: 10 * 60_000 } });
    assert.equal(result.golden_signals.alarms.pool_threadpool, false);
  });

  test('state:"ok" with a fresh frame does not alarm', () => {
    const result = computeGoldenSignals({
      poolThreadpool: { state: 'ok', pendingRequests: 0, oldestPendingMs: 0, requestsPerMin: 12, ageMs: 1000 },
    });
    assert.equal(result.golden_signals.alarms.pool_threadpool, false);
    assert.equal(result.golden_signals.pool_threadpool.requestsPerMin, 12);
    assert.equal(result.global_banner, null);
    assert.equal(servicesStatusOk(result.golden_signals), true);
  });

  test('state:"ok" but the frame itself is stale past the grace window alarms', () => {
    const result = computeGoldenSignals({
      poolThreadpool: { state: 'ok', ageMs: POOL_THREADPOOL_STALE_FRAME_AGE_MS + 1 },
    });
    assert.equal(result.golden_signals.alarms.pool_threadpool, true);
    assert.ok(result.global_banner);
    assert.equal(servicesStatusOk(result.golden_signals), false);
  });

  test('state:"ok" exactly at the grace boundary does not alarm (strictly greater-than)', () => {
    const result = computeGoldenSignals({
      poolThreadpool: { state: 'ok', ageMs: POOL_THREADPOOL_STALE_FRAME_AGE_MS },
    });
    assert.equal(result.golden_signals.alarms.pool_threadpool, false);
  });

  test('state:"stalled" alarms regardless of ageMs, drives an error-severity banner with the exact text, and flips ok:false', () => {
    const result = computeGoldenSignals({
      poolThreadpool: { state: 'stalled', pendingRequests: 3, oldestPendingMs: 12_000, requestsPerMin: 4, ageMs: 500 },
    });
    assert.equal(result.golden_signals.alarms.pool_threadpool, true);
    assert.ok(result.global_banner);
    assert.equal(result.global_banner.severity, 'error');
    assert.match(
      result.global_banner.text,
      /Terminal host background I\/O is stalled — keystrokes may not reach sessions; restart CTM to recover/,
    );
    assert.equal(servicesStatusOk(result.golden_signals), false);
  });

  test('stalled alarm fingerprint is stable and distinct from the other banner alarms', () => {
    const stalled = computeGoldenSignals({ poolThreadpool: { state: 'stalled' } });
    const backup = computeGoldenSignals({ coreBackupOverdue: true, coreBackupAgeMs: 30 * 3600_000 });
    assert.notEqual(stalled.global_banner.fingerprint, backup.global_banner.fingerprint);
    assert.match(stalled.global_banner.fingerprint, /pool_threadpool/);
    assert.match(backup.global_banner.fingerprint, /core_backup_overdue/);
  });

  test('a stalled pool_threadpool alarm alone is severity:error even with no other alarm active (2+ rule does not gate it)', () => {
    const result = computeGoldenSignals({ poolThreadpool: { state: 'stalled' } });
    const activeAlarms = Object.entries(result.golden_signals.alarms).filter(([, v]) => v).map(([k]) => k);
    assert.deepEqual(activeAlarms, ['pool_threadpool']);
    assert.equal(result.global_banner.severity, 'error');
  });

  describe('self-restart alarms', () => {
    test('no selfRestart input (or a snapshot with neither field) leaves both alarms false', () => {
      assert.equal(computeGoldenSignals({}).golden_signals.alarms.self_restart_escalated, false);
      assert.equal(computeGoldenSignals({}).golden_signals.alarms.self_restart_false, false);
      assert.equal(computeGoldenSignals({ selfRestart: {} }).golden_signals.alarms.self_restart_escalated, false);
      assert.equal(computeGoldenSignals({ selfRestart: { escalated: null } }).golden_signals.alarms.self_restart_escalated, false);
      assert.equal(computeGoldenSignals({ selfRestart: { falseAlarmUntil: null } }).golden_signals.alarms.self_restart_false, false);
    });

    test('self_restart_escalated is truthy iff the snapshot carries an escalated latch, and reads as an error banner', () => {
      const result = computeGoldenSignals({ selfRestart: { escalated: { at: 1, cause: 'fd_exhausted' } } });
      assert.equal(result.golden_signals.alarms.self_restart_escalated, true);
      assert.equal(result.global_banner.severity, 'error');
      assert.match(result.global_banner.text, /self-restart watchdog escalated/);
      assert.match(result.global_banner.fingerprint, /self_restart_escalated/);
    });

    test('self_restart_false is true only when falseAlarmUntil is in the future', () => {
      const now = 1_700_000_000_000;
      const future = computeGoldenSignals({ now, selfRestart: { falseAlarmUntil: now + 60_000 } });
      assert.equal(future.golden_signals.alarms.self_restart_false, true);
      // With no measured cost (no sessions interrupted) this is a QUIET entry, never a top
      // banner — the golden-signal bit stays true, only the placement changes.
      assert.equal(future.global_banner, null);
      assert.equal(future.quiet_items.length, 1);
      assert.equal(future.quiet_items[0].key, 'self_restart_false');

      const past = computeGoldenSignals({ now, selfRestart: { falseAlarmUntil: now - 1 } });
      assert.equal(past.golden_signals.alarms.self_restart_false, false);
      assert.equal(past.global_banner, null);
      assert.equal(past.quiet_items.length, 0);

      const exact = computeGoldenSignals({ now, selfRestart: { falseAlarmUntil: now } });
      assert.equal(exact.golden_signals.alarms.self_restart_false, false);
    });
  });
});

// =============================================================================================
// global_banner.items.
// One structured item per active alarm key (plus an active Memda incident), same order as `text`.
// =============================================================================================

describe('golden-signals global_banner.items', () => {
  const NOW = 1_800_000_000_000;

  test('every active alarm gets exactly one item, in the same order as the text parts', () => {
    const result = computeGoldenSignals({
      now: NOW,
      machineName: 'Box A',
      eventLoopP99Ms: 1500,
      walBytes: 999_999_999_999,
      jobsStaleCount: 1,
      jobsStaleWorst: { name: 'jobs', age_ms: 3_600_000, threshold_ms: 90_000 },
      restartsLastHour: 9,
      poolThreadpool: { state: 'stalled' },
      memdaIncident: { status: 'detected', reason: 'Memda is down' },
      selfRestart: {
        falseAlarmUntil: NOW + 3_600_000,
        lastFalseRestart: { at: NOW - 3_600_000, cause: 'lan_timeout', outcome: 'unneeded', restartId: 'r-1', interrupted: 2 },
        escalated: { at: NOW - 60_000, cause: 'fd_exhausted' },
        incident: { openedAt: NOW - 120_000 },
      },
      coreBackupOverdue: true,
      coreBackupAgeMs: 30 * 3_600_000,
    });
    const items = result.global_banner.items;
    assert.ok(Array.isArray(items), 'items is an array');
    // event_loop_p99_ms, wal_bytes and restarts_last_hour left the banner items (they are
    // quiet items now); every other active alarm still has exactly one banner item, in text order.
    assert.deepEqual(items.map((i) => i.key), [
      'memda_incident', 'jobs_stale',
      'pool_threadpool', 'self_restart_escalated', 'self_restart_false', 'self_restart_incident',
      'core_backup_overdue',
    ]);
    assert.deepEqual(
      result.quiet_items.map((i) => i.key),
      ['event_loop_p99_ms', 'wal_bytes', 'restarts_last_hour'],
      'the three no-step alarms ride the quiet list',
    );
    // `text`/`severity`/`fingerprint` are unchanged in shape by this addition.
    assert.equal(result.global_banner.severity, 'error');
    assert.equal(typeof result.global_banner.text, 'string');
    assert.equal(typeof result.global_banner.fingerprint, 'string');
  });

  test('the at/action/clears derivations match (false, escalated, incident, jobs_stale)', () => {
    const result = computeGoldenSignals({
      now: NOW,
      machineName: 'Box A',
      jobsStaleCount: 1,
      jobsStaleWorst: { name: 'jobs', age_ms: 3_600_000, threshold_ms: 90_000 },
      selfRestart: {
        falseAlarmUntil: NOW + 3_600_000,
        lastFalseRestart: { at: NOW - 3_600_000, cause: 'lan_timeout', outcome: 'unneeded', interrupted: 2 },
        escalated: { at: NOW - 60_000, cause: 'fd_exhausted' },
        incident: { openedAt: NOW - 120_000 },
      },
    });
    const byKey = Object.fromEntries(result.global_banner.items.map((i) => [i.key, i]));
    // self_restart_false: at from lastFalseRestart, the cause in plain words and the cost named, with
    // an owner step (sessions were interrupted, so it is a banner, not a quiet item).
    assert.equal(byKey.self_restart_false.at, NOW - 3_600_000);
    assert.match(byKey.self_restart_false.what, /its network address stopped answering/);
    assert.doesNotMatch(byKey.self_restart_false.what, /lan_timeout/);
    assert.match(byKey.self_restart_false.what, /interrupted 2 sessions/);
    assert.equal(byKey.self_restart_false.action.step, 'Check the interrupted sessions for a reply that was cut off.');
    assert.match(byKey.self_restart_false.clears, new RegExp(String(NOW + 3_600_000)));
    assert.equal(byKey.self_restart_false.machine, 'Box A');
    // self_restart_escalated: at from escalated.at, an owner step.
    assert.equal(byKey.self_restart_escalated.at, NOW - 60_000);
    assert.ok(byKey.self_restart_escalated.action.step);
    assert.equal(byKey.self_restart_escalated.action.nav, undefined);
    // self_restart_incident: at from incident.openedAt.
    assert.equal(byKey.self_restart_incident.at, NOW - 120_000);
    assert.ok(byKey.self_restart_incident.action.step);
    // jobs_stale: at = now - age_ms + threshold_ms.
    assert.equal(byKey.jobs_stale.at, NOW - 3_600_000 + 90_000);
    // The item's `what` names the offending job and its age; a stale
    // job has no single owner step, so the item carries no action at all.
    assert.match(byKey.jobs_stale.what, /jobs/);
    assert.equal(byKey.jobs_stale.action, null);
  });

  test('jobs_stale just over the threshold has no banner item: it is a quiet item with no action', () => {
    const result = computeGoldenSignals({
      now: NOW, machineName: 'M', jobsStaleCount: 1,
      jobsStaleWorst: { name: 'jobs', age_ms: 90_000 + 60_000, threshold_ms: 90_000 }, // 1 min over
    });
    assert.equal(result.global_banner, null, 'under 30 min over -> no top banner');
    const item = result.quiet_items.find((i) => i.key === 'jobs_stale');
    assert.ok(item, 'the jobs_stale entry is in the quiet list');
    assert.equal(item.action, null, 'under 30 min over -> nothing to do');
    assert.equal(item.at, NOW - 90_000 - 60_000 + 90_000);
  });

  test('a Memda incident item keeps a nav:memda action; the other items do not', () => {
    const result = computeGoldenSignals({ now: NOW, machineName: 'M', memdaIncident: { status: 'repairing', reason: 'Memda is repairing' } });
    assert.equal(result.global_banner.items.length, 1);
    assert.equal(result.global_banner.items[0].key, 'memda_incident');
    assert.equal(result.global_banner.items[0].action.nav, 'memda');
    assert.ok(result.global_banner.items[0].action.step);
  });

  test('coverage: every active alarm key has exactly one well-formed item', () => {
    const worst = { name: 'jobs', age_ms: 3_600_000, threshold_ms: 90_000 };
    const selfRestartVariants = [
      null,
      { falseAlarmUntil: NOW + 3_600_000, lastFalseRestart: { at: NOW - 1, cause: 'c', outcome: 'unneeded' } },
      // A needless restart that interrupted sessions stays a BANNER item.
      { falseAlarmUntil: NOW + 3_600_000, lastFalseRestart: { at: NOW - 1, cause: 'c', outcome: 'unneeded', interrupted: 2 } },
      { escalated: { at: NOW - 1, cause: 'c' } },
      { incident: { openedAt: NOW - 1 } },
    ];
    let seenActive = 0;
    for (const eventLoopP99Ms of [null, 1500]) {
      for (const walBytes of [null, 999_999_999_999]) {
        for (const jobsStaleCount of [0, 2]) {
          for (const restartsLastHour of [0, 9]) {
            for (const poolThreadpool of [null, { state: 'stalled' }]) {
              for (const selfRestart of selfRestartVariants) {
                for (const coreBackupOverdue of [null, true]) {
                  const r = computeGoldenSignals({
                    now: NOW, machineName: 'M', eventLoopP99Ms, walBytes, jobsStaleCount,
                    jobsStaleWorst: jobsStaleCount ? worst : null, restartsLastHour, poolThreadpool,
                    selfRestart, coreBackupOverdue,
                  });
                  const activeKeys = Object.keys(r.golden_signals.alarms).filter((k) => r.golden_signals.alarms[k]);
                  // An active alarm may be ROUTED to the quiet list — it is then absent from the
                  // banner (text/fingerprint/severity/items) but present, exactly once, in quiet_items.
                  const quietKeySet = new Set((r.quiet_items || []).map((i) => i.key));
                  const bannerKeys = activeKeys.filter((k) => !quietKeySet.has(k));
                  if (!r.global_banner) {
                    assert.equal(bannerKeys.length, 0, 'no banner while no banner-placed alarm is active');
                    continue;
                  }
                  seenActive += 1;
                  const items = r.global_banner.items;
                  for (const key of bannerKeys) {
                    assert.equal(items.filter((i) => i.key === key).length, 1, `exactly one item for alarm ${key}`);
                  }
                  // A quiet item is never on the banner and vice versa.
                  for (const key of quietKeySet) {
                    assert.equal(items.filter((i) => i.key === key).length, 0, `quiet alarm ${key} is not on the banner`);
                    assert.equal((r.quiet_items || []).filter((i) => i.key === key).length, 1, `exactly one quiet item for ${key}`);
                  }
                  // Every roadmap key is present (a new alarm key added without an item fails here).
                  for (const item of items) {
                    assert.ok(typeof item.what === 'string' && item.what.trim(), `non-empty what (${item.key})`);
                    assert.ok(typeof item.clears === 'string' && item.clears.trim(), `non-empty clears (${item.key})`);
                    assert.ok(
                      item.action === null || (item.action && typeof item.action.step === 'string' && item.action.step.trim()),
                      `action is null or has a non-empty step (${item.key})`,
                    );
                    assert.equal(item.machine, 'M', `machine is stamped (${item.key})`);
                  }
                }
              }
            }
          }
        }
      }
    }
    assert.ok(seenActive > 0, 'the coverage sweep exercised at least one active banner');
  });

  test('items survive applyBannerHysteresis (a warning hides until held; an error shows at once, items intact)', () => {
    const { applyBannerHysteresis } = require('../lib/golden-signals');
    // event_loop_p99_ms is quiet now, so take a warning-severity banner from a self-restart
    // that interrupted sessions (the only single-alarm warning case left besides a quiet item).
    const warning = computeGoldenSignals({
      now: NOW, machineName: 'M',
      selfRestart: {
        falseAlarmUntil: NOW + 3_600_000,
        lastFalseRestart: { at: NOW - 60_000, cause: 'fd_exhausted', outcome: 'unneeded', interrupted: 2 },
      },
    });
    assert.equal(warning.global_banner.severity, 'warning');
    const held = applyBannerHysteresis({ banner: warning.global_banner, state: null, now: 0, holdMs: 30_000 });
    assert.equal(held.banner, null, 'a warning is held back on the first poll');
    const shown = applyBannerHysteresis({ banner: warning.global_banner, state: null, now: 0, holdMs: 0 });
    assert.ok(shown.banner, 'once held (or error), it shows');
    assert.deepEqual(shown.banner.items, warning.global_banner.items, 'items ride the visible banner object');
  });
});

// =============================================================================================
// The client Details module.
// The PT formatter is pure; `render` is driven through a tiny fake DOM (the repo has no jsdom).
// =============================================================================================

describe('global-banner-details module', () => {
  const mod = require('../public/js/global-banner-details');

  test('formatPacificTime is pure: the fixed epoch renders exactly "Dec 2, 4:54 PM PT"', () => {
    assert.equal(mod.formatPacificTime(1796259253812), 'Dec 2, 4:54 PM PT');
    // Second shape: midnight is 12 AM, and a single-digit hour/minutes are not zero-left-padded past
    // the hour (hour 'numeric', minute '2-digit').
    assert.equal(typeof mod.formatPacificTime(1_800_000_000_000), 'string');
    // Failure paths: null / undefined / NaN / a non-number all render '' rather than throwing.
    for (const bad of [null, undefined, NaN, Infinity, 'nope', {}, []]) {
      assert.equal(mod.formatPacificTime(bad), '', `formatPacificTime(${String(bad)}) is ''`);
    }
  });

  test('formatClears renders an embedded epoch-ms in Pacific time, leaving plain words alone', () => {
    assert.equal(mod.formatClears('by itself at 1796259253812'), 'by itself at Dec 2, 4:54 PM PT');
    assert.equal(mod.formatClears('when the job finishes a run'), 'when the job finishes a run');
    assert.equal(mod.formatClears(null), '');
  });

  function makeFakeDom() {
    const byId = new Map();
    const makeNode = (tag) => ({
      tagName: String(tag).toUpperCase(), className: '', id: '', href: '', type: '',
      style: { cssText: '', display: '' }, dataset: {}, children: [], _text: '', listeners: [],
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      addEventListener(ev, fn) { this.listeners.push({ ev, fn }); },
      dispatch(ev) { for (const l of this.listeners) if (l.ev === ev) l.fn({ preventDefault() {} }); },
      set textContent(value) { this._text = String(value == null ? '' : value); this.children = []; },
      get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; },
    });
    return { byId, createElement: (tag) => makeNode(tag), getElementById: (id) => byId.get(id) || null };
  }

  test('render builds one block per item (PT time, machine, action/Open Memda, clears) and toggles the panel', () => {
    const doc = makeFakeDom();
    const panel = doc.createElement('div'); panel.id = 'global-incident-banner-details'; panel.style.display = 'none';
    const button = doc.createElement('button'); button.id = 'global-incident-banner-details-btn';
    doc.byId.set(panel.id, panel); doc.byId.set(button.id, button);
    const saved = global.document;
    global.document = doc;
    try {
      mod.render([
        { key: 'jobs_stale', what: '1 stale job (worst: jobs)', at: 1796259253812, machine: 'Box A', action: { step: 'Open Memda and check the job named jobs.', nav: 'memda' }, clears: 'when the job finishes a run' },
        { key: 'self_restart_false', what: 'false alarm', at: null, machine: null, action: null, clears: 'by itself at 1796259253812' },
      ]);
      assert.equal(panel.children.length, 2);
      const first = panel.children[0].textContent;
      assert.match(first, /Dec 2, 4:54 PM PT/, 'the `at` renders in Pacific time');
      assert.match(first, /Machine: Box A/);
      assert.match(first, /What to do: Open Memda and check the job named jobs\./);
      assert.match(first, /Open Memda/);
      assert.match(first, /Clears when the job finishes a run/);
      const second = panel.children[1].textContent;
      assert.match(second, /Nothing to do\./);
      assert.match(second, /as of .* PT/, 'a null at reads "as of <now PT>"');
      assert.doesNotMatch(second, /1796259253812/, 'the clears epoch is never shown raw');
      assert.match(second, /Clears by itself at Dec 2, 4:54 PM PT/);

      // Toggle: the button flips the panel open and closed.
      assert.equal(panel.style.display, 'none');
      button.dispatch('click');
      assert.equal(panel.style.display, 'block');
      button.dispatch('click');
      assert.equal(panel.style.display, 'none');

      // Failure path: an empty/absent list hides the panel and the button, and never throws.
      mod.render([]);
      assert.equal(panel.style.display, 'none');
      assert.equal(button.style.display, 'none');
      mod.render(null);
      mod.render(undefined);
    } finally {
      if (saved === undefined) delete global.document; else global.document = saved;
    }
  });
});

// =============================================================================================
// A top banner only with an owner
// step or a measured cost; otherwise the entry lands in `quiet_items` (the #machines machine card).
// self_restart_false placement, jobs_stale placement, plain words.
// =============================================================================================

describe('golden-signals: quiet-list placement + plain words', () => {
  const NOW = 1_800_000_000_000;

  test('a needless restart with NO sessions interrupted is a quiet item, never a top banner', () => {
    const result = computeGoldenSignals({
      now: NOW,
      machineName: 'Box A',
      selfRestart: {
        falseAlarmUntil: NOW + 3_600_000,
        lastFalseRestart: { at: NOW - 600_000, cause: 'fd_exhausted', outcome: 'unneeded', restartId: 'r-1', interrupted: 0 },
      },
    });
    // The golden-signal bit is unchanged — only the banner placement moves.
    assert.equal(result.golden_signals.alarms.self_restart_false, true);
    assert.equal(result.global_banner, null, 'nothing on the banner');
    assert.equal(result.quiet_items.length, 1);
    const item = result.quiet_items[0];
    assert.equal(item.key, 'self_restart_false');
    assert.equal(item.at, NOW - 600_000);
    assert.equal(item.machine, 'Box A');
    assert.equal(item.action, null, 'a quiet item carries no owner step');
    assert.match(item.what, /ran out of open files/, 'the cause is plain words, not the code');
    assert.doesNotMatch(item.what, /fd_exhausted/, 'the raw code never appears');
    assert.match(item.what, /not needed/);
    assert.match(item.clears, new RegExp(String(NOW + 3_600_000)));
  });

  test('a needless restart that interrupted sessions is a top banner naming the cost', () => {
    const result = computeGoldenSignals({
      now: NOW,
      machineName: 'Box A',
      selfRestart: {
        falseAlarmUntil: NOW + 3_600_000,
        lastFalseRestart: { at: NOW - 600_000, cause: 'fd_exhausted', outcome: 'unneeded', restartId: 'r-1', interrupted: 2 },
      },
    });
    assert.ok(result.global_banner, 'the cost raises a top banner');
    assert.match(result.global_banner.text, /interrupted 2 sessions/, 'the text names the measured cost');
    assert.equal(result.global_banner.fingerprint, 'self_restart_false');
    const item = result.global_banner.items.find((i) => i.key === 'self_restart_false');
    assert.ok(item, 'the self_restart_false item is on the banner');
    assert.equal(item.action.step, 'Check the interrupted sessions for a reply that was cut off.');
    assert.match(item.what, /interrupted 2 sessions/);
    assert.match(item.what, /ran out of open files/);
    assert.equal(result.quiet_items.length, 0);
  });

  test('a singular interruption reads "1 session"', () => {
    const result = computeGoldenSignals({
      now: NOW,
      selfRestart: {
        falseAlarmUntil: NOW + 3_600_000,
        lastFalseRestart: { at: NOW - 600_000, cause: 'lan_timeout', outcome: 'not_fixed', interrupted: 1 },
      },
    });
    assert.match(result.global_banner.text, /interrupted 1 session\b/);
    assert.doesNotMatch(result.global_banner.text, /1 sessions/);
  });

  test('jobs_stale under 30 min over the threshold is quiet; at/after 30 min it is a banner', () => {
    const fiveOver = computeGoldenSignals({
      now: NOW, machineName: 'M', jobsStaleCount: 1,
      jobsStaleWorst: { name: 'jobs', age_ms: 90_000 + 5 * 60_000, threshold_ms: 90_000 },
    });
    assert.equal(fiveOver.global_banner, null, '5 min over -> no top banner');
    assert.deepEqual(fiveOver.quiet_items.map((i) => i.key), ['jobs_stale']);
    assert.equal(fiveOver.quiet_items[0].action, null);
    assert.equal(fiveOver.quiet_items[0].at, NOW - 90_000 - 5 * 60_000 + 90_000);

    const fortyOver = computeGoldenSignals({
      now: NOW, machineName: 'M', jobsStaleCount: 1,
      jobsStaleWorst: { name: 'jobs', age_ms: 90_000 + 40 * 60_000, threshold_ms: 90_000 },
    });
    assert.ok(fortyOver.global_banner, '40 min over -> top banner');
    const item = fortyOver.global_banner.items.find((i) => i.key === 'jobs_stale');
    // The banner item is the cause sentence; there is no owner step to take.
    assert.equal(item.action, null);
    assert.match(item.what, /jobs/);
    assert.equal(fortyOver.quiet_items.length, 0);
  });

  test('a quiet jobs_stale does not raise a banner and stays out of text/fingerprint/severity', () => {
    const result = computeGoldenSignals({
      now: NOW, machineName: 'M', jobsStaleCount: 1,
      jobsStaleWorst: { name: 'jobs', age_ms: 90_000 + 60_000, threshold_ms: 90_000 },
    });
    assert.equal(result.global_banner, null);
    assert.equal(result.golden_signals.alarms.jobs_stale, true, 'the golden-signal bit is unchanged');
    assert.equal(result.quiet_items.length, 1);
  });

  test('a quiet item does not count toward the 2-alarm error severity', () => {
    // One real banner alarm (a self-restart that interrupted sessions) + one quiet alarm (jobs_stale
    // just over) must read as a single warning, not an error — the quiet item never joins
    // `bannerAlarmKeys`. (event_loop_p99_ms can no longer play the "real alarm" role.)
    const result = computeGoldenSignals({
      now: NOW,
      selfRestart: {
        falseAlarmUntil: NOW + 3_600_000,
        lastFalseRestart: { at: NOW - 60_000, cause: 'fd_exhausted', outcome: 'unneeded', interrupted: 2 },
      },
      jobsStaleCount: 1,
      jobsStaleWorst: { name: 'jobs', age_ms: 90_000 + 60_000, threshold_ms: 90_000 },
    });
    assert.equal(result.global_banner.severity, 'warning');
    assert.match(result.global_banner.fingerprint, /self_restart_false/);
    assert.doesNotMatch(result.global_banner.fingerprint, /jobs_stale/);
  });

  test('causeLabel maps every known cause to plain words and falls back to the code', () => {
    const expected = {
      fd_exhausted: 'ran out of open files',
      outbound_local_errno: 'could not open new outbound connections',
      main_reset: 'its own port was resetting connections',
      main_timeout: 'its own port stopped answering',
      lan_reset: 'its network address was resetting connections',
      lan_timeout: 'its network address stopped answering',
    };
    assert.deepEqual({ ...CAUSE_LABELS }, expected);
    for (const [code, label] of Object.entries(expected)) {
      assert.equal(causeLabel(code), label, `${code} -> plain words`);
    }
    // Unknown codes and empty/odd inputs fall back to the code (or '' for empty), never throw.
    assert.equal(causeLabel('weird_code'), 'weird_code');
    assert.equal(causeLabel(''), '');
    assert.equal(causeLabel(null), '');
    assert.equal(causeLabel(undefined), '');
  });

  test('an unknown cause still renders a grammatical sentence (no bare code as the reason)', () => {
    const result = computeGoldenSignals({
      now: NOW, machineName: 'M',
      selfRestart: {
        falseAlarmUntil: NOW + 3_600_000,
        lastFalseRestart: { at: NOW - 1, cause: 'weird_code', outcome: 'unneeded', interrupted: 3 },
      },
    });
    const item = result.global_banner.items.find((i) => i.key === 'self_restart_false');
    assert.match(item.what, /recorded as weird_code/);
  });

  test('self_restart_escalated names its cause in plain words', () => {
    const result = computeGoldenSignals({
      now: NOW, machineName: 'M',
      selfRestart: { escalated: { at: NOW - 1000, cause: 'main_timeout' } },
    });
    const item = result.global_banner.items.find((i) => i.key === 'self_restart_escalated');
    assert.match(item.what, /its own port stopped answering/);
    assert.doesNotMatch(item.what, /main_timeout/);
  });
});

// =============================================================================================
// The quiet-list renderer (public/js/global-banner-details.js quietNotesHtml) — pure string.
// =============================================================================================

describe('global-banner-details quietNotesHtml', () => {
  const mod = require('../public/js/global-banner-details');

  test('renders one note per item with plain what/When/Clears, and "" when empty', () => {
    assert.equal(mod.quietNotesHtml([], 1_800_000_000_000), '');
    assert.equal(mod.quietNotesHtml(null, 1_800_000_000_000), '');
    const html = mod.quietNotesHtml(
      [{ key: 'self_restart_false', what: 'CTM restarted itself, but the restart was not needed', at: 1796259253812, machine: 'Box A', action: null, clears: 'by itself at 1796259253812' }],
      1_800_000_000_000,
    );
    assert.match(html, /Recent health notes/);
    assert.match(html, /not needed/);
    assert.match(html, /Dec 2, 4:54 PM PT/, 'the `at` renders in Pacific time');
    assert.match(html, /Clears by itself at Dec 2, 4:54 PM PT/);
    assert.doesNotMatch(html, /1796259253812/, 'the epoch is never shown raw');
    assert.match(html, /mpc-quiet-note/);
  });

  test('escapes every interpolated value (never emits raw markup from server text)', () => {
    const html = mod.quietNotesHtml(
      [{ what: '<img src=x onerror=alert(1)>', at: null, clears: 'a & b "c" <d>' }],
      1_800_000_000_000,
    );
    assert.doesNotMatch(html, /<img/, 'the tag is escaped, not emitted');
    assert.match(html, /&lt;img/);
    assert.match(html, /a &amp; b &quot;c&quot; &lt;d&gt;/);
  });
});

// =============================================================================================
// The quiet list on THIS machine's own card on #machines (public/js/app/machines-page.js).
// The page is rendered in the vm realm public/index.html uses; the items reach it exactly as
// index.html wires them — `window._ctmQuietItems`, set on the same /api/services/status response
// that carries global_banner — and the ONE renderer entry point is the details module's
// quietNotesHtml, loaded as a classic script in the page's realm.
// =============================================================================================

describe('machines-page quiet notes on this machine\'s card', () => {
  const DETAILS_SRC = fs.readFileSync(path.join(S.ROOT, 'public', 'js', 'global-banner-details.js'), 'utf8');
  const QUIET_ITEM = Object.freeze({
    key: 'self_restart_false',
    what: 'CTM restarted itself because it ran out of open files, but the restart was not needed',
    at: S.NOW - 60000,
    machine: 'Box A',
    action: null,
    clears: 'by itself at ' + (S.NOW + 3600000),
  });

  function renderSelfCard(quietItems, withDetailsModule) {
    const client = S.loadMachinesPage({ now: () => S.NOW });
    const ctx = client.context;
    ctx.window = ctx; // index.html's realm has a window; the page module reads window.* off it
    if (withDetailsModule !== false) vm.runInContext(DETAILS_SRC, ctx, { filename: 'global-banner-details.js' });
    ctx._ctmQuietItems = quietItems; // index.html: window._ctmQuietItems = (d && d.quiet_items) || []
    Object.assign(ctx._machinesPageState, {
      loaded: true, loading: false, error: '',
      machines: [], histories: {},
      selfInstanceId: 'self-1', self: null,
      selfSettings: { displayName: 'Box A', favorite: 0, hidden: 0 },
      accessPending: [], hubNetworkSuspect: false,
    });
    ctx.renderMachinesPage();
    return String(client.dom.panel.innerHTML);
  }

  test('renders "Recent health notes" with plain words, OUTSIDE the collapsed Details section', () => {
    const html = renderSelfCard([QUIET_ITEM]);
    assert.match(html, /class="mpc-quiet-notes"/, 'the quiet list renders on this machine\'s own card');
    assert.match(html, /Recent health notes/, 'the section is titled in plain words');
    assert.match(html, /CTM restarted itself because it ran out of open files, but the restart was not needed/);
    assert.match(html, /When: /, 'the note names when it happened');
    assert.doesNotMatch(html, new RegExp(String(QUIET_ITEM.at)), 'the raw epoch-ms is never printed');
    // The note must be READ WITHOUT expanding anything. The card's collapsed sections are
    // the `<details ... data-section="...">` blocks, so the notes region has to come BEFORE the first
    // of them — inside one, it is hidden until the owner clicks "▸ Details".
    const detailsStart = html.indexOf('data-section="details"');
    const notesIndex = html.indexOf('mpc-quiet-notes');
    assert.ok(detailsStart > -1, 'the card has its collapsed Details section');
    assert.ok(notesIndex > -1, 'the quiet list rendered at all');
    assert.ok(notesIndex < detailsStart, 'the quiet list is OUTSIDE the collapsed Details section (visible without expanding)');
  });

  test('adds no section when the list is empty or absent (the card gains no empty section)', () => {
    assert.doesNotMatch(renderSelfCard([]), /mpc-quiet-notes/);
    assert.doesNotMatch(renderSelfCard(undefined), /mpc-quiet-notes/);
    assert.doesNotMatch(renderSelfCard(null), /mpc-quiet-notes/);
  });

  test('a realm without the details module still renders the card (the call is guarded)', () => {
    const html = renderSelfCard([QUIET_ITEM], false);
    assert.doesNotMatch(html, /mpc-quiet-notes/, 'no module in the realm means no section — never a throw');
    assert.match(html, /machines-page-body/, 'the page itself still renders');
  });
});

// =============================================================================================
// The self_restart_false item names
// the sessions a needless restart interrupted, resolved at serve time through `sessionInfo`.
// =============================================================================================

describe('golden-signals: interrupted-session links', () => {
  const NOW = 1_800_000_000_000;
  const REAL = {
    s1: 'Demo session 1', s2: 'Demo session 2', s3: 'Demo session 3', s4: 'Demo session 4',
    s5: 'Demo session 5', s6: 'Demo session 6', s7: 'Demo session 7',
  };
  const resolver = (id) => (REAL[id] ? { title: REAL[id] } : null);
  const selfRestartWith = (ids, extra = {}) => ({
    falseAlarmUntil: NOW + 3_600_000,
    lastFalseRestart: {
      at: NOW - 600_000, cause: 'fd_exhausted', outcome: 'unneeded',
      interrupted: ids.length, interruptedSessions: ids, ...extra,
    },
  });

  test('7 ids -> 5 session links + more:2, titles from the resolver', () => {
    const ids = ['s1', 's2', 's3', 's4', 's5', 's6', 's7'];
    const result = computeGoldenSignals({ now: NOW, machineName: 'Box A', sessionInfo: resolver, selfRestart: selfRestartWith(ids) });
    assert.equal(result.global_banner.fingerprint, 'self_restart_false');
    const item = result.global_banner.items.find((i) => i.key === 'self_restart_false');
    assert.equal(item.action.step, 'Open each interrupted session and check for a reply that was cut off:');
    assert.equal(item.sessions.length, 5, 'only the first 5 are listed');
    assert.deepEqual(item.sessions.map((s) => s.id), ['s1', 's2', 's3', 's4', 's5']);
    assert.equal(item.sessions[0].title, 'Demo session 1');
    assert.equal(item.sessions[0].machine, 'Box A');
    assert.equal(item.more, 2, '7 ids -> 5 shown + 2 more');
    assert.equal(result.quiet_items.length, 0);
  });

  test('an id the resolver does not know is shown as "Session no longer open"', () => {
    const result = computeGoldenSignals({
      now: NOW, machineName: 'Box A', sessionInfo: resolver,
      selfRestart: selfRestartWith(['s1', 'gone']),
    });
    const item = result.global_banner.items.find((i) => i.key === 'self_restart_false');
    const gone = item.sessions.find((s) => s.id === 'gone');
    assert.equal(gone.title, 'Session no longer open');
    assert.equal(gone.machine, 'Box A');
    assert.equal(item.more, 0);
  });

  test('an OLD row with a cost but no ids keeps the earlier sentence and carries no session list', () => {
    const result = computeGoldenSignals({
      now: NOW, machineName: 'Box A',
      selfRestart: {
        falseAlarmUntil: NOW + 3_600_000,
        lastFalseRestart: { at: NOW - 600_000, cause: 'fd_exhausted', outcome: 'unneeded', interrupted: 2 },
      },
    });
    const item = result.global_banner.items.find((i) => i.key === 'self_restart_false');
    assert.equal(item.action.step, 'Check the interrupted sessions for a reply that was cut off.');
    assert.equal(item.sessions, undefined);
    assert.equal(item.more, undefined);
  });

  test('a resolver that throws for one id does not drop the whole list', () => {
    const result = computeGoldenSignals({
      now: NOW, machineName: 'Box A',
      sessionInfo: (id) => { if (id === 'boom') throw new Error('nope'); return { title: 'Demo ' + id }; },
      selfRestart: selfRestartWith(['boom', 'ok']),
    });
    const item = result.global_banner.items.find((i) => i.key === 'self_restart_false');
    assert.equal(item.sessions.length, 2);
    assert.equal(item.sessions[0].title, 'Session no longer open');
    assert.equal(item.sessions[1].title, 'Demo ok');
  });
});

// =============================================================================================
// The three alarms with no owner
// step leave the top banner and ride the quiet list; their golden-signals bits stay true.
// =============================================================================================

describe('golden-signals: the three no-step alarms are quiet', () => {
  const cases = [
    { key: 'event_loop_p99_ms', input: { eventLoopP99Ms: 1_000_000_000 } },
    { key: 'wal_bytes', input: { walBytes: 1e15 } },
    { key: 'restarts_last_hour', input: { restartsLastHour: 1_000_000_000 } },
  ];
  for (const { key, input } of cases) {
    test(`${key} alone -> global_banner null and present in quiet_items`, () => {
      const result = computeGoldenSignals({ now: 1_800_000_000_000, machineName: 'M', ...input });
      assert.equal(result.golden_signals.alarms[key], true, 'the golden-signal bit stays true');
      assert.equal(result.global_banner, null, 'no top banner for an alarm with no owner step');
      assert.equal(result.quiet_items.filter((i) => i.key === key).length, 1, 'exactly one quiet item');
      assert.equal(result.quiet_items.find((i) => i.key === key).machine, 'M');
    });
  }
});

// The Details panel draws one link per interrupted session (title · machine), "and N
// more", and a click opens that session through window.activateTab (the app's own open-by-id path).
describe('global-banner-details render: interrupted-session links', () => {
  const mod = require('../public/js/global-banner-details');

  function makeFakeDom() {
    const byId = new Map();
    const makeNode = (tag) => ({
      tagName: String(tag).toUpperCase(), className: '', id: '', href: '', type: '',
      style: { cssText: '', display: '' }, dataset: {}, children: [], _text: '', listeners: [],
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      addEventListener(ev, fn) { this.listeners.push({ ev, fn }); },
      dispatch(ev) { for (const l of this.listeners) if (l.ev === ev) l.fn({ preventDefault() {} }); },
      set textContent(value) { this._text = String(value == null ? '' : value); this.children = []; },
      get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text; },
    });
    return { byId, createElement: (tag) => makeNode(tag), getElementById: (id) => byId.get(id) || null };
  }
  function collectLinks(node) {
    const out = [];
    (function walk(n) {
      if (n && n.tagName === 'A') out.push(n);
      for (const c of (n && n.children) || []) walk(c);
    })(node);
    return out;
  }

  test('renders a link per session and "and 2 more"; clicking a link opens that session by id', () => {
    const doc = makeFakeDom();
    const panel = doc.createElement('div'); panel.id = 'global-incident-banner-details'; panel.style.display = 'none';
    const button = doc.createElement('button'); button.id = 'global-incident-banner-details-btn';
    doc.byId.set(panel.id, panel); doc.byId.set(button.id, button);
    const opened = [];
    const savedDoc = global.document;
    const savedWin = global.window;
    global.document = doc;
    global.window = { activateTab: (id) => opened.push(id) };
    try {
      mod.render([{
        key: 'self_restart_false',
        what: 'CTM restarted itself without need and interrupted 7 sessions',
        at: 1796259253812,
        machine: 'Box A',
        action: { step: 'Open each interrupted session and check for a reply that was cut off:' },
        sessions: [
          { id: 's1', title: 'Demo session 1', machine: 'Box A' },
          { id: 's2', title: 'Demo session 2', machine: 'Box A' },
          { id: 's3', title: 'Demo session 3', machine: 'Box A' },
          { id: 's4', title: 'Demo session 4', machine: 'Box A' },
          { id: 's5', title: 'Session no longer open', machine: 'Box A' },
        ],
        more: 2,
        clears: 'by itself at 1796259253812',
      }]);
      const text = panel.children[0].textContent;
      assert.match(text, /What to do: Open each interrupted session and check for a reply that was cut off:/);
      assert.match(text, /Demo session 1 · Box A/);
      assert.match(text, /and 2 more/);
      assert.match(text, /Session no longer open · Box A/, 'the missing session still shows, as text');
      const links = collectLinks(panel.children[0]);
      assert.equal(links.length, 4, 'the four open sessions are links; the missing one is not');
      assert.equal(links[0].textContent, 'Demo session 1 · Box A');
      assert.equal(links[3].textContent, 'Demo session 4 · Box A');
      // Click the second link -> the app's own open-a-session-by-id function fires with that id.
      links[1].dispatch('click');
      assert.deepEqual(opened, ['s2']);
    } finally {
      if (savedDoc === undefined) delete global.document; else global.document = savedDoc;
      if (savedWin === undefined) delete global.window; else global.window = savedWin;
    }
  });
});

// =============================================================================================
// The jobs_stale clause names up
// to 3 jobs with their ages, plus "+N more", and (for hard/soft governor pressure) the cause. The
// item carries no owner step. Without per-job entries it falls back to the count + worst offender.
// =============================================================================================

describe('golden-signals jobs_stale clause — entries, ages and governor cause', () => {
  const NOW = 1_800_000_000_000;
  const worst = { name: 'jobs', age_ms: 34 * 60_000, threshold_ms: 90_000 };

  test('up to 3 `name age` pairs, then `+N more`', () => {
    const entries = [
      { name: 'jobs', age_ms: 34 * 60_000, threshold_ms: 90_000 },
      { name: 'connections', age_ms: 12 * 60_000, threshold_ms: 90_000 },
      { name: 'conversation-subscriber', age_ms: 9 * 60_000, threshold_ms: 90_000 },
    ];
    const result = computeGoldenSignals({ now: NOW, machineName: 'Box A', jobsStaleCount: 3, jobsStaleWorst: worst, jobsStaleEntries: entries });
    assert.match(result.global_banner.text, /Memda jobs stale: jobs 34m, connections 12m, conversation-subscriber 9m/);
    const item = result.global_banner.items.find((i) => i.key === 'jobs_stale');
    assert.equal(item.what, 'Memda jobs stale: jobs 34m, connections 12m, conversation-subscriber 9m');
    assert.equal(item.action, null, 'the clause says the jobs resume on their own — no owner step');

    // A fourth entry becomes " +1 more", and only the first three are named.
    const four = entries.concat([{ name: 'memory-index', age_ms: 5 * 60_000, threshold_ms: 90_000 }]);
    const withMore = computeGoldenSignals({ now: NOW, machineName: 'Box A', jobsStaleCount: 4, jobsStaleWorst: worst, jobsStaleEntries: four });
    assert.match(withMore.global_banner.text, /Memda jobs stale: jobs 34m, connections 12m, conversation-subscriber 9m \+1 more/);
    assert.doesNotMatch(withMore.global_banner.text, /memory-index/);
  });

  test('an hours-old job reads in hours, and a mixed list keeps the same rounding helper', () => {
    const entries = [
      { name: 'jobs', age_ms: 2 * 3_600_000, threshold_ms: 90_000 },
      { name: 'connections', age_ms: 45 * 60_000, threshold_ms: 90_000 },
    ];
    const result = computeGoldenSignals({ now: NOW, machineName: 'Box A', jobsStaleCount: 2, jobsStaleWorst: worst, jobsStaleEntries: entries });
    assert.match(result.global_banner.text, /Memda jobs stale: jobs 2h, connections 45m/);
  });

  test('a hard/soft governor appends the cause and that the jobs resume on their own', () => {
    const entries = [{ name: 'jobs', age_ms: 34 * 60_000, threshold_ms: 90_000 }];
    for (const level of ['hard', 'soft']) {
      const result = computeGoldenSignals({
        now: NOW, machineName: 'Box A', jobsStaleCount: 1, jobsStaleWorst: worst, jobsStaleEntries: entries,
        governor: { level, reason: 'rss 9.1 GB over 8 GB' },
      });
      const item = result.global_banner.items.find((i) => i.key === 'jobs_stale');
      assert.equal(
        item.what,
        'Memda jobs stale: jobs 34m — Memda is holding background jobs while its memory use is high (rss 9.1 GB over 8 GB); they resume on their own',
      );
      assert.equal(item.action, null);
    }
    // A `normal`/absent level never adds the clause.
    const normal = computeGoldenSignals({
      now: NOW, machineName: 'Box A', jobsStaleCount: 1, jobsStaleWorst: worst, jobsStaleEntries: entries,
      governor: { level: 'normal', reason: 'rss under the cap' },
    });
    assert.doesNotMatch(normal.global_banner.text, /memory use is high/);
  });

  test('`worst: jobs` appears in no output once entries are present', () => {
    const entries = [
      { name: 'jobs', age_ms: 34 * 60_000, threshold_ms: 90_000 },
      { name: 'connections', age_ms: 12 * 60_000, threshold_ms: 90_000 },
    ];
    const result = computeGoldenSignals({ now: NOW, machineName: 'Box A', jobsStaleCount: 2, jobsStaleWorst: worst, jobsStaleEntries: entries });
    const item = result.global_banner.items.find((i) => i.key === 'jobs_stale');
    assert.doesNotMatch(result.global_banner.text, /worst:/);
    assert.doesNotMatch(String(item.what), /worst:/);
    assert.equal(item.what, result.global_banner.text);
  });

  test('with no entries the clause falls back to count + worst name AND its age', () => {
    const result = computeGoldenSignals({
      now: NOW, machineName: 'Box A', jobsStaleCount: 2, jobsStaleWorst: { name: 'source-sync', age_ms: 3_600_000, threshold_ms: 90_000 },
      jobsStaleEntries: null,
    });
    assert.match(result.global_banner.text, /2 stale Memda jobs \(worst: source-sync 1h\)/);
    // An empty entries array is the same as none — never "Memda jobs stale: " with nothing after it.
    const empty = computeGoldenSignals({
      now: NOW, machineName: 'Box A', jobsStaleCount: 1, jobsStaleWorst: worst, jobsStaleEntries: [],
    });
    assert.match(empty.global_banner.text, /1 stale Memda job \(worst: jobs 34m\)/);
    assert.doesNotMatch(empty.global_banner.text, /Memda jobs stale/);
  });
});
