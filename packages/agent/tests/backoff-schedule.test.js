'use strict';
/**
 * Backoff schedule table.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const {
  decideJobDispatch,
  DEFAULT_BACKOFF_SCHEDULE_MS,
  backoffForFailureCount,
} = require('../jobs/job-dispatch-decision');

const NOW = new Date('2026-04-25T12:00:00Z').getTime();

// The row shape is a `jobs` row — the failure streak is the
// consecutive_failures column and "when did it last finish" is last_run_at_ms;
// the per-run `recentExecutions[]` array the skills row carried is gone.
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
    next_run_at_ms: NOW - 60_000,
    last_run_at_ms: null,
  }, overrides);
}

describe('backoff schedule', () => {
  describe('DEFAULT_BACKOFF_SCHEDULE_MS', () => {
    it('matches the intended backoff schedule: [30s, 60s, 5m, 15m, 60m]', () => {
      assert.deepStrictEqual(DEFAULT_BACKOFF_SCHEDULE_MS, [
        30_000, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000,
      ]);
    });
  });

  describe('backoffForFailureCount', () => {
    it('returns 0 for first failure (immediate retry)', () => {
      assert.strictEqual(backoffForFailureCount(1), 0);
    });

    it('returns 30s for 2nd failure', () => {
      assert.strictEqual(backoffForFailureCount(2), 30_000);
    });

    it('returns 60s for 3rd failure', () => {
      assert.strictEqual(backoffForFailureCount(3), 60_000);
    });

    it('caps at last entry (60min) for high counts', () => {
      assert.strictEqual(backoffForFailureCount(99), 60 * 60_000);
    });

    it('honors a custom schedule', () => {
      const custom = [1000, 2000, 4000];
      assert.strictEqual(backoffForFailureCount(2, custom), 1000);
      assert.strictEqual(backoffForFailureCount(3, custom), 2000);
      assert.strictEqual(backoffForFailureCount(99, custom), 4000);
    });
  });

  describe('decideJobDispatch with table-driven backoff', () => {
    it('runs after 1 failure (no backoff for first)', () => {
      const decision = decideJobDispatch(fakeJob({
        consecutive_failures: 1,
        last_run_at_ms: NOW - 120_000,
      }), { now: NOW });
      assert.strictEqual(decision.decision, 'run');
    });

    it('backs off 30s after 2 failures (vs old 5min)', () => {
      const decision = decideJobDispatch(fakeJob({
        consecutive_failures: 2,
        last_run_at_ms: NOW - 10_000, // 10s ago, well within 30s
      }), { now: NOW });
      assert.strictEqual(decision.decision, 'skip');
      assert.strictEqual(decision.reason, 'backed_off');
      assert.strictEqual(decision.details.backoff_ms, 30_000);
      assert.strictEqual(decision.details.schedule_source, 'default');
    });

    it('exits backoff after 30s elapsed (was 5min)', () => {
      const decision = decideJobDispatch(fakeJob({
        consecutive_failures: 2,
        last_run_at_ms: NOW - 35_000, // 35s ago, past the 30s window
      }), { now: NOW });
      assert.strictEqual(decision.decision, 'run');
    });

    it('respects a per-job retry.backoff_schedule_ms (Item A)', () => {
      const decision = decideJobDispatch(fakeJob({
        consecutive_failures: 2,
        last_run_at_ms: NOW - 1_500, // 1.5s ago
        retry: { backoff_schedule_ms: [5000, 10_000, 20_000] }, // aggressive
      }), { now: NOW });
      assert.strictEqual(decision.reason, 'backed_off');
      assert.strictEqual(decision.details.backoff_ms, 5000);
      assert.strictEqual(decision.details.schedule_source, 'job');
    });

    it('ctx.backoffSchedule overrides the job row', () => {
      const decision = decideJobDispatch(fakeJob({
        consecutive_failures: 2,
        last_run_at_ms: NOW - 800,
        retry: { backoff_schedule_ms: [10_000] }, // 10s
      }), {
        now: NOW,
        backoffSchedule: [3000], // 3s override
      });
      assert.strictEqual(decision.details.backoff_ms, 3000);
      assert.strictEqual(decision.details.schedule_source, 'ctx');
    });

    it('legacy backoffBaseMs/backoffMaxMs still works (back-compat)', () => {
      // Old-style: base 5min × 2^0 = 5min for 2nd failure
      const decision = decideJobDispatch(fakeJob({
        consecutive_failures: 2,
        last_run_at_ms: NOW - 100_000,
      }), {
        now: NOW,
        backoffBaseMs: 300_000,
        backoffMaxMs: 7_200_000,
      });
      // Still in 5min window since last_run_at_ms was 100s ago
      assert.strictEqual(decision.reason, 'backed_off');
      // Backoff_ms should reflect the synthesized first-entry (5min)
      assert.strictEqual(decision.details.backoff_ms, 300_000);
    });
  });
});
