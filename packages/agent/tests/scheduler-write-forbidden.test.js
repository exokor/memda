'use strict';
// A scheduler job that throws SQLITE_READONLY is a defect
// (a loop wrote directly instead of routing through brainWrite), not a
// transient condition to retry forever. The scheduler must disable that job
// after its first such failure, record ONE deduplicated incident, and skip
// it on every subsequent tick (re-enabled only by a daemon restart).

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Scheduler } = require('../lib/scheduler');
const incidentLogModule = require('../lib/incident-log');
const { waitFor } = require('../../../tools/wait-for');

function makeJob(name, overrides = {}) {
  return {
    name,
    run: overrides.run || (async () => ({ ok: true })),
    intervalMs: overrides.intervalMs || 60000,
    priority: overrides.priority ?? 5,
    ...overrides,
  };
}

describe('scheduler write-forbidden disable', () => {
  let scheduler;
  let previousNetworkClassEnforce;
  let originalGetIncidentLog;
  let recordedIncidents;

  before(() => {
    // Same reason as tests/scheduler.test.js: unclassified jobs get paused
    // under CTM_NETWORK_MODE=local-only (set by run-hermetic.js) unless this
    // gate is disabled — unrelated to what this suite is testing.
    previousNetworkClassEnforce = process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
    process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = '0';
  });

  after(() => {
    if (previousNetworkClassEnforce === undefined) delete process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE;
    else process.env.MEMDA_SCHED_NETWORK_CLASS_ENFORCE = previousNetworkClassEnforce;
  });

  beforeEach(() => {
    scheduler = new Scheduler({ tickMs: 20, shutdownTimeoutMs: 500, minRefireGapMs: 0 });
    recordedIncidents = [];
    originalGetIncidentLog = incidentLogModule.getIncidentLog;
    incidentLogModule.getIncidentLog = () => ({
      recordDeduplicated: (event, opts) => { recordedIncidents.push({ event, opts }); return true; },
    });
  });

  afterEach(async () => {
    incidentLogModule.getIncidentLog = originalGetIncidentLog;
    try { await scheduler.shutdown(); } catch { /* expected: shutdown after a test failure must not mask the original assertion failure */ }
  });

  it('disables the job after one SQLITE_READONLY failure, records exactly one incident, and skips it on the next 3 ticks', async () => {
    let runCount = 0;
    scheduler.register(makeJob('readonly-job', {
      intervalMs: 20,
      run: async () => {
        runCount += 1;
        const err = new Error('attempt to write a readonly database');
        err.code = 'SQLITE_READONLY';
        throw err;
      },
    }));
    // barrier: a canary job on the SAME tick loop. Every canary run below is
    // one scheduler tick that considered readonly-job and skipped it as
    // write-forbidden (`scheduler.js:1120` `_ineligibleReason` -> 'write-forbidden'),
    // so "three more ticks must not re-dispatch it" is a causal fact rather than
    // the 80 ms delay this replaced (which proved nothing under load).
    let tickRuns = 0;
    scheduler.register(makeJob('tick-canary', { intervalMs: 20, run: async () => { tickRuns += 1; } }));

    const firstError = new Promise((resolve) => {
      scheduler.on('jobError', (name) => { if (name === 'readonly-job') resolve(); });
    });
    scheduler.start();
    await firstError;

    const state = scheduler.getState('readonly-job');
    assert.equal(state.disabledReason, 'write_forbidden');
    assert.ok(Number.isFinite(state.disabledAt) && state.disabledAt > 0);
    assert.match(state.disabledError, /attempt to write a readonly database/);
    assert.equal(runCount, 1, 'run() must not be called again after being disabled');

    assert.equal(recordedIncidents.length, 1, 'exactly one incident must be recorded');
    assert.equal(recordedIncidents[0].event.type, 'memda_job_write_forbidden');
    assert.equal(recordedIncidents[0].event.operation, 'readonly-job');
    assert.match(recordedIncidents[0].event.message, /attempt to write a readonly database/);

    const disabled = scheduler.getDisabledJobs();
    assert.equal(disabled.length, 1);
    assert.equal(disabled[0].name, 'readonly-job');
    assert.equal(disabled[0].reason, 'write_forbidden');
    assert.ok(disabled[0].since > 0);
    assert.match(disabled[0].error, /attempt to write a readonly database/);

    // Three more ticks (tickMs=20) must not re-dispatch the job or record a
    // second incident.
    const ticksAtDisable = tickRuns;
    await waitFor(() => tickRuns >= ticksAtDisable + 3, { label: 'three scheduler ticks after the disable' });
    assert.equal(runCount, 1, 'a disabled job must never run again');
    assert.equal(recordedIncidents.length, 1, 'no duplicate incident on subsequent ticks');
  });

  it('does not disable a job that throws a non-SQLITE_READONLY error', async () => {
    let runCount = 0;
    scheduler.register(makeJob('other-error-job', {
      intervalMs: 20,
      run: async () => {
        runCount += 1;
        throw new Error('boom');
      },
    }));

    const firstError = new Promise((resolve) => {
      scheduler.on('jobError', (name) => { if (name === 'other-error-job') resolve(); });
    });
    scheduler.start();
    await firstError;

    const state = scheduler.getState('other-error-job');
    assert.equal(state.disabledReason, undefined);
    assert.equal(recordedIncidents.length, 0);

    // The job must be free to run again (not disabled): wait on the very state
    // the assertion reads (another dispatch), never on a delay.
    const secondRunCountAtLeast = runCount;
    await waitFor(() => runCount > secondRunCountAtLeast, { label: 'a non-write-forbidden job keeps retrying' });
    assert.ok(runCount > secondRunCountAtLeast, 'a non-write-forbidden job must keep retrying');
    assert.equal(scheduler.getDisabledJobs().length, 0);
  });
});
