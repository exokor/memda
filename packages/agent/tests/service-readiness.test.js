'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ServiceReadinessTracker,
  buildServiceReadiness,
} = require('../lib/service-readiness');
const { composeHealthz } = require('../lib/health');

// ---------------------------------------------------------------------------
// Brain read pool readiness — per-lane start-failure state. The pool's
// getStatus({compact:true}) worker objects carry start_failures / backoff_until
// / last_start_error; slot 0 is the interactive lane, the rest bulk.
// ---------------------------------------------------------------------------
const NOW_MS = Date.parse('2026-06-15T12:00:00.000Z');
const isoAt = (offsetMs) => new Date(NOW_MS + offsetMs).toISOString();

function slot(over = {}) {
  return {
    index: 0,
    latencyClass: 'interactive',
    ready: true,
    start_failures: 0,
    backoff_until: null,
    last_start_error: null,
    ...over,
  };
}

test('service readiness: interactive slot in backoff is blocked with retry evidence', () => {
  const readiness = buildServiceReadiness({
    brainQuery: {
      workers: [
        slot({
          latencyClass: 'interactive',
          ready: false,
          backoff_until: isoAt(2000),
          start_failures: 3,
          last_start_error: { code: 'MEMDA_QUERY_SERVICE_EXITED', message: 'x', at: isoAt(-5000) },
        }),
        slot({ index: 1, latencyClass: 'bulk', ready: true }),
      ],
    },
  }, { nowMs: NOW_MS });

  assert.equal(readiness.status, 'blocked');
  const reason = readiness.reasons.find((r) => r.code === 'brain_query_unavailable');
  assert.ok(reason, `missing brain_query_unavailable in ${JSON.stringify(readiness.reasons)}`);
  assert.equal(reason.severity, 'error');
  assert.equal(reason.detail.retry_after_ms, 2000);
  assert.equal(reason.detail.start_failures, 3);
  assert.equal(reason.detail.last_start_error.code, 'MEMDA_QUERY_SERVICE_EXITED');
});

test('service readiness: a bulk slot in backoff degrades but never blocks', () => {
  const readiness = buildServiceReadiness({
    brainQuery: {
      workers: [
        slot({ latencyClass: 'interactive', ready: true }),
        slot({ index: 1, latencyClass: 'bulk', ready: false, backoff_until: isoAt(1500) }),
      ],
    },
  }, { nowMs: NOW_MS });

  assert.equal(readiness.status, 'degraded');
  const reason = readiness.reasons.find((r) => r.code === 'brain_query_bulk_degraded');
  assert.ok(reason, `missing brain_query_bulk_degraded in ${JSON.stringify(readiness.reasons)}`);
  assert.equal(reason.severity, 'warning');
  assert.deepEqual(reason.detail.slots, [1]);
  assert.ok(!readiness.reasons.some((r) => r.code === 'brain_query_unavailable'));
});

test('service readiness: ready interactive slot with no bulk backoff stays ok', () => {
  const readiness = buildServiceReadiness({
    brainQuery: {
      workers: [
        slot({ latencyClass: 'interactive', ready: true }),
        slot({ index: 1, latencyClass: 'bulk', ready: true }),
      ],
    },
  }, { nowMs: NOW_MS });

  assert.equal(readiness.status, 'ok');
  assert.equal(readiness.reasons.length, 0);
});

test('service readiness: a slot whose backoff has expired (trial due) adds no reason', () => {
  const readiness = buildServiceReadiness({
    brainQuery: {
      workers: [
        slot({ latencyClass: 'interactive', ready: false, backoff_until: isoAt(-1000) }),
        slot({ index: 1, latencyClass: 'bulk', ready: false, backoff_until: isoAt(-1000) }),
      ],
    },
  }, { nowMs: NOW_MS });

  assert.equal(readiness.status, 'ok');
  assert.equal(readiness.reasons.length, 0);
});

test('service readiness: an unconstructed brain query service adds no reason', () => {
  for (const brainQuery of [undefined, null, { ready: false, unavailable: true }]) {
    const readiness = buildServiceReadiness({ brainQuery }, { nowMs: NOW_MS });
    assert.equal(readiness.status, 'ok');
    assert.equal(readiness.reasons.length, 0);
  }
});

test('service readiness: a degraded api snapshot degrades readiness with its error code', () => {
  const readiness = buildServiceReadiness({
    brainQuery: {
      workers: [
        slot({ latencyClass: 'interactive', ready: true }),
        slot({ index: 1, latencyClass: 'bulk', ready: true }),
      ],
    },
    apiSnapshot: {
      degraded: true,
      age_ms: 9000,
      last_error: { code: 'MEMDA_QUERY_TIMEOUT' },
    },
  }, { nowMs: NOW_MS });

  assert.equal(readiness.status, 'degraded');
  const reason = readiness.reasons.find((r) => r.code === 'api_snapshot_degraded');
  assert.ok(reason, `missing api_snapshot_degraded in ${JSON.stringify(readiness.reasons)}`);
  assert.equal(reason.severity, 'warning');
  assert.equal(reason.detail.last_error, 'MEMDA_QUERY_TIMEOUT');
  assert.equal(reason.detail.age_ms, 9000);
});

test('composeHealthz: readiness.brain_query is the LAST readiness key and projects the pool', () => {
  // composeHealthz reads the real clock, so the backoff window must be
  // relative to now (not NOW_MS, which is a fixed past instant).
  const future = new Date(Date.now() + 2000).toISOString();
  const brainQuery = {
    size: 3,
    workers: [
      slot({
        latencyClass: 'interactive',
        ready: false,
        backoff_until: future,
        last_start_error: { code: 'MEMDA_QUERY_SERVICE_EXITED', message: 'x', at: isoAt(-5000) },
      }),
      slot({ index: 1, latencyClass: 'bulk', ready: true }),
      slot({ index: 2, latencyClass: 'bulk', ready: true }),
    ],
  };
  const out = composeHealthz({
    brainQuery,
    apiSnapshot: { degraded: true, age_ms: 9000, last_error: { code: 'MEMDA_QUERY_TIMEOUT' } },
  });

  assert.equal(Object.keys(out.readiness).at(-1), 'brain_query');
  const projected = out.readiness.brain_query;
  assert.equal(projected.ready, false);
  assert.equal(projected.interactive_ready, false);
  assert.equal(projected.bulk_ready, 2);
  assert.ok(projected.retry_after_ms > 0 && projected.retry_after_ms <= 2000, `retry_after_ms=${projected.retry_after_ms}`);
  assert.equal(projected.backoff_until, future);
  assert.equal(projected.last_start_error.code, 'MEMDA_QUERY_SERVICE_EXITED');
  assert.equal(projected.snapshot_degraded, true);
});

test('composeHealthz: readiness.brain_query is null when no pool was ever constructed', () => {
  const out = composeHealthz({});
  assert.equal(Object.keys(out.readiness).at(-1), 'brain_query');
  assert.equal(out.readiness.brain_query, null);
  assert.equal(composeHealthz({ brainQuery: { ready: false, unavailable: true } }).readiness.brain_query, null);
});

test('service readiness treats closed idle brain writer as healthy', () => {
  const readiness = buildServiceReadiness({
    eventLoop: { enabled: true, max_ms: 0, p99_ms: 0, peak_ms: 0 },
    runtime: { active: [] },
    brainWriter: {
      closed: true,
      pending: 0,
      maxDepth: 1000,
      idle: true,
    },
  }, { nowMs: Date.parse('2026-06-15T12:00:00.000Z') });

  assert.equal(readiness.status, 'ok');
  assert.equal(readiness.reasons.length, 0);
});

test('service readiness reports recent event-loop stalls', () => {
  const readiness = buildServiceReadiness({
    eventLoop: {
      enabled: true,
      max_ms: 40,
      p99_ms: 25,
      peak_ms: 6500,
      last_warning: {
        at: '2026-06-15T11:59:00.000Z',
        maxMs: 6500,
      },
    },
  }, { nowMs: Date.parse('2026-06-15T12:00:00.000Z') });

  assert.equal(readiness.status, 'blocked');
  assert.equal(readiness.reasons[0].code, 'event_loop_blocked');
  assert.equal(readiness.reasons[0].detail.last_warning_age_ms, 60000);
});

test('service readiness ignores stale event-loop warnings', () => {
  const readiness = buildServiceReadiness({
    eventLoop: {
      enabled: true,
      max_ms: 20,
      p99_ms: 10,
      peak_ms: 6500,
      last_warning: {
        at: '2026-06-15T11:00:00.000Z',
        maxMs: 6500,
      },
    },
  }, { nowMs: Date.parse('2026-06-15T12:00:00.000Z') });

  assert.equal(readiness.status, 'ok');
});

test('service readiness retains severe incident-ring evidence for fifteen minutes', () => {
  const readiness = buildServiceReadiness({
    eventLoop: {
      enabled: true,
      max_ms: 10,
      p99_ms: 5,
      incidents: {
        incidents: [{
          at: '2026-06-15T11:50:00.000Z',
          delay_ms: 900,
          classification: 'worker_pressure',
        }],
      },
    },
  }, { nowMs: Date.parse('2026-06-15T12:00:00.000Z') });

  assert.equal(readiness.status, 'degraded');
  assert.equal(readiness.reasons[0].code, 'event_loop_slow');
  assert.equal(readiness.reasons[0].detail.classification, 'worker_pressure');
});

test('service readiness lets recovered event-loop warnings expire quickly', () => {
  const readiness = buildServiceReadiness({
    eventLoop: {
      enabled: true,
      max_ms: 20,
      p99_ms: 10,
      peak_ms: 6500,
      last_warning: {
        at: '2026-06-15T11:58:58.999Z',
        maxMs: 6500,
      },
    },
  }, { nowMs: Date.parse('2026-06-15T12:00:00.000Z') });

  assert.equal(readiness.status, 'ok');
});

test('service readiness reports writer backlog and stalled runtime work', () => {
  const readiness = buildServiceReadiness({
    runtime: { active: [{ name: 'brain.write.private@example.com', ageMs: 45000 }] },
    brainWriter: {
      closed: false,
      pending: 85,
      maxDepth: 100,
    },
  }, { nowMs: Date.parse('2026-06-15T12:00:00.000Z') });

  assert.equal(readiness.status, 'degraded');
  assert.ok(readiness.reasons.some((r) => r.code === 'runtime_operation_long'));
  assert.ok(readiness.reasons.some((r) => r.code === 'brain_writer_backlog'));
  assert.ok(!JSON.stringify(readiness).includes('private@example.com'));
});

test('service readiness uses worker timeout budget for scheduler jobs', () => {
  const readiness = buildServiceReadiness({
    runtime: {
      active: [{
        name: 'scheduler.job.tasks',
        ageMs: 60 * 1000,
        meta: { worker_timeout_ms: 180 * 1000, worker_requested: true },
      }],
    },
  }, { nowMs: Date.parse('2026-06-15T12:00:00.000Z') });

  assert.equal(readiness.status, 'ok');
  assert.equal(readiness.reasons.length, 0);
});

test('service readiness still warns when worker jobs approach timeout', () => {
  const readiness = buildServiceReadiness({
    runtime: {
      active: [{
        name: 'scheduler.job.tasks',
        ageMs: 150 * 1000,
        meta: { worker_timeout_ms: 180 * 1000, worker_requested: true },
      }],
    },
  }, { nowMs: Date.parse('2026-06-15T12:00:00.000Z') });

  assert.equal(readiness.status, 'degraded');
  assert.equal(readiness.reasons[0].code, 'runtime_operation_long');
  assert.equal(readiness.reasons[0].detail.worker_timeout_ms, 180000);
});

test('service readiness includes provider/service alerts without making process blocked', () => {
  const readiness = buildServiceReadiness({
    serviceHealth: {
      level: 'error',
      title: 'AI provider timed out',
      message: 'The provider did not answer.',
      counts: { current: 1 },
    },
  }, { nowMs: Date.parse('2026-06-15T12:00:00.000Z') });

  assert.equal(readiness.status, 'degraded');
  assert.equal(readiness.reasons[0].code, 'service_alert');
});

test('service readiness tracker debounces unchanged signatures', () => {
  const tracker = new ServiceReadinessTracker({ transitionQuietMs: 30000 });
  const input = {
    brainWriter: { pending: 9, maxDepth: 10, closed: false },
  };
  const first = tracker.snapshot(input, { nowMs: 1000 });
  const second = tracker.snapshot(input, { nowMs: 11000 });
  const third = tracker.snapshot(input, { nowMs: 32000 });

  assert.equal(first.transition.changed, true);
  assert.equal(second.transition.changed, false);
  assert.equal(second.transition.notify, false);
  assert.equal(third.transition.changed, false);
  assert.equal(third.transition.notify, true);
  assert.equal(first.transition.sequence, second.transition.sequence);
});
