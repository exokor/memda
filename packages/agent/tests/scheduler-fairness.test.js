'use strict';
/**
 * Scheduler fairness: least-recently-run tie-break + hydrated
 * lastSuccessAt.
 *
 * The scheduler-fairness contract:
 *   The starvation mechanism (equal lane+priority, name tie-break, size-1 maintenance pool)
 *   Part A: LRU tie-break, hydrate lastSuccessAt, no poller reshuffle
 *   Enforcement rows (starvation meta-test, staleness hydration test, poller registry test)
 *   The test-plan row this file implements
 *
 * Three properties:
 *   Real Scheduler + fake timers, size-1 maintenance pool, the two production
 *          sub-tick pollers (2 s / 5 s) plus three 24 h jobs: over 60 ticks every due
 *          24 h job runs at least once. Fails on the original name-tie-break comparator,
 *          which lets brain-clock-seed (always due, alphabetically first) take the single
 *          slot on every tick and never dispatch the daily jobs.
 *   After a simulated restart, lastSuccessAt comes from persisted state
 *          (last_finished_at + consecutive_errors = 0) so getJobsStaleness() can see a
 *          daily job overdue past 3x its interval instead of restarting its clock at boot.
 *   Every sub-tick registration in agent.js that lands in a size-1 pool is on the
 *          test-owned allow-list, with a reason (the two pollers keep their pool,
 *          interval and priority — the tie-break alone ends the starvation).
 *
 * No process.env mutation and no wall-clock waits: the tick loop is driven entirely by
 * node:test's fake timers, so every verdict is host-speed independent.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Scheduler } = require('../lib/scheduler');

// The agent workspace directory, off the layout table (`memda` here, `packages/agent` in the OSS
// export): the failure message below names a repository-relative source file.
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');
const AGENT_DIR = projectDirs()[NAME_TO_PROJECT.get('@memda/agent')];

const DAY_MS = 24 * 60 * 60 * 1000;
const TICK_MS = 5000;

// flush() awaits a REAL setImmediate (the mocked timers only cover
// setTimeout/setInterval/Date), which is what a mocked-timer test needs between
// tick() and its next assertion to let a dispatched job's async chain settle.
const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Production shape: maintenance pool of size 1, every job lane 2 /
 * priority 11. Agent.js registers all five of these with networkClass 'local'.
 */
function productionMaintenanceJob(name, intervalMs, onRun) {
  return {
    name,
    intervalMs,
    pool: 'maintenance',
    lane: 2,
    priority: 11,
    networkClass: 'local',
    run: async () => {
      onRun(name);
      return { ok: true };
    },
  };
}

function maintenanceScheduler() {
  return new Scheduler({ tickMs: TICK_MS, pools: { maintenance: 1 } });
}

describe('scheduler fairness', () => {
  test('60 ticks on a size-1 pool — every due 24 h job runs at least once', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const runs = new Map();
    const order = [];
    const onRun = (name) => {
      order.push(name);
      runs.set(name, (runs.get(name) || 0) + 1);
    };
    const scheduler = maintenanceScheduler();
    // The two production sub-tick pollers (agent.js: brain-clock-seed 5 s,
    // brain-join-import 2 s) — both no-ops on a machine with nothing to seed
    // or join, both due on every 5 s tick, both alphabetically first.
    scheduler.register(productionMaintenanceJob('brain-clock-seed', 5000, onRun));
    scheduler.register(productionMaintenanceJob('brain-join-import', 2000, onRun));
    // The three starved daily jobs, due from the first tick.
    scheduler.register(productionMaintenanceJob('brain-retention', DAY_MS, onRun));
    scheduler.register(productionMaintenanceJob('daily-backup', DAY_MS, onRun));
    scheduler.register(productionMaintenanceJob('helper-rules-probe', DAY_MS, onRun));

    scheduler.start();
    try {
      for (let i = 0; i < 60; i += 1) {
        t.mock.timers.tick(TICK_MS);
        await flush();
      }
    } finally {
      await scheduler.shutdown();
    }

    for (const name of ['brain-retention', 'daily-backup', 'helper-rules-probe']) {
      assert.ok(
        (runs.get(name) || 0) >= 1,
        `due 24 h job "${name}" never dispatched in 60 ticks (runs: ${JSON.stringify([...runs])})`,
      );
    }
    assert.ok((runs.get('brain-clock-seed') || 0) > 0, 'the 5 s poller should have run — it is always due');
    assert.ok((runs.get('brain-join-import') || 0) > 0, 'the 2 s poller should have run — it is always due');
    // The pollers must not monopolize the pool while a due daily job waits:
    // all three daily jobs are served inside the first few dispatches.
    for (const name of ['brain-retention', 'daily-backup', 'helper-rules-probe']) {
      assert.ok(
        order.slice(0, 6).includes(name),
        `"${name}" was not served among the first dispatches (order: ${order.slice(0, 8).join(', ')})`,
      );
    }
  });

  test('(load variant): 6 pollers at 2 s + 10 daily jobs — every daily job runs within 16 ticks of being due', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
    const firstRunTick = new Map();
    let tick = 0;
    const scheduler = maintenanceScheduler();
    // Poller names deliberately sort BEFORE the daily jobs, so the original
    // name tie-break would keep handing the single slot to a poller forever.
    for (let i = 1; i <= 6; i += 1) {
      scheduler.register(productionMaintenanceJob(`alpha-poller-${i}`, 2000, () => {}));
    }
    for (let i = 1; i <= 10; i += 1) {
      const name = `zeta-daily-${i}`;
      scheduler.register(productionMaintenanceJob(name, DAY_MS, () => {
        if (!firstRunTick.has(name)) firstRunTick.set(name, tick);
      }));
    }
    scheduler.start();
    try {
      for (tick = 1; tick <= 60; tick += 1) {
        t.mock.timers.tick(TICK_MS);
        await flush();
      }
    } finally {
      await scheduler.shutdown();
    }

    for (let i = 1; i <= 10; i += 1) {
      const name = `zeta-daily-${i}`;
      assert.ok(firstRunTick.has(name), `"${name}" never dispatched in 60 ticks`);
      assert.ok(
        firstRunTick.get(name) <= 16,
        `"${name}" first ran on tick ${firstRunTick.get(name)} — a due daily job must not wait longer than 16 ticks`,
      );
    }
  });

  test('lastSuccessAt hydrates from persisted state, so jobs_stale fires for an overdue daily job', () => {
    const nowMs = Date.now();
    const fourDaysAgo = nowMs - 4 * DAY_MS;
    // A box that restarts many times a day: the scheduler has just booted, and
    // the job's last successful finish is four days back (persisted).
    const brain = {
      getSchedulerJobState: () => ({
        last_run_at: fourDaysAgo,
        last_finished_at: fourDaysAgo,
        consecutive_errors: 0,
        next_eligible_at: fourDaysAgo + DAY_MS,
        run_count: 113,
        error_count: 0,
        last_error: null,
      }),
    };
    const scheduler = new Scheduler({ persistJobState: true, persistBrain: brain });
    scheduler.register(productionMaintenanceJob('daily-backup', DAY_MS, () => {}));

    const state = scheduler.getState('daily-backup');
    assert.equal(
      state.lastSuccessAt,
      fourDaysAgo,
      'a stored finish with consecutive_errors = 0 is the success reference',
    );
    // A pre-boot success counts once the job's first due run here has had
    // min(threshold, 5 min) to happen -- the box booted 10 minutes ago, so it does.
    scheduler._startedAt = nowMs - 10 * 60 * 1000;
    const staleness = scheduler.getJobsStaleness({ nowMs });
    assert.equal(staleness.count, 1, `an overdue daily job must be stale (got ${JSON.stringify(staleness)})`);
    assert.deepEqual(staleness.names, ['daily-backup']);
    assert.equal(staleness.worst.name, 'daily-backup');
    assert.equal(staleness.worst.threshold_ms, 3 * DAY_MS);
    assert.equal(staleness.worst.age_ms, 4 * DAY_MS);
    // ...but not in its first five minutes after boot: it has not been due here yet.
    scheduler._startedAt = nowMs - 60 * 1000;
    assert.equal(scheduler.getJobsStaleness({ nowMs }).count, 0, 'downtime before this boot is not a missed run');
  });

  test('a seeded idle box shows no stale poller before its first due run', () => {
    const bootAt = Date.now();
    const seededAt = bootAt - 2 * 60 * 60 * 1000; // the copy's last recorded success, two hours old
    const brain = {
      getSchedulerJobState: () => ({
        last_run_at: seededAt, last_finished_at: seededAt, consecutive_errors: 0,
        next_eligible_at: seededAt + 2000, run_count: 500, error_count: 0, last_error: null,
      }),
    };
    const scheduler = new Scheduler({ persistJobState: true, persistBrain: brain });
    // The production shape of brain-join-import: a 2 s poller first due 75 s after boot.
    scheduler.register({ ...productionMaintenanceJob('brain-join-import', 2000, () => {}), startDelayMs: 75000 });
    scheduler._startedAt = bootAt;
    assert.equal(scheduler.getState('brain-join-import').lastSuccessAt, seededAt, 'hydration is unchanged');
    // One threshold = 3 x the job's EFFECTIVE interval, max(2000, 2 x tickMs): the scheduler cannot deliver a
    // 2 s poller faster than every other tick (shared size-1 maintenance pool), so 6 s would be a false stale.
    const graceEndMs = 75000 + Math.max(2000, scheduler._tickMs * 2) * 3;
    for (const offsetMs of [1000, 30000, 75000, 81000, graceEndMs]) {
      assert.equal(scheduler.getJobsStaleness({ nowMs: bootAt + offsetMs }).count, 0,
        `boot+${offsetMs} ms: the job has not had its first due run plus one threshold yet`);
    }
    // Never running after that IS starvation, and still reads stale.
    const starved = scheduler.getJobsStaleness({ nowMs: bootAt + graceEndMs + 1 });
    assert.deepEqual(starved.names, ['brain-join-import']);
  });

  test('a stored finish after errors does not become a success reference', () => {
    const nowMs = Date.now();
    const fourDaysAgo = nowMs - 4 * DAY_MS;
    const brain = {
      getSchedulerJobState: () => ({
        last_run_at: fourDaysAgo,
        last_finished_at: fourDaysAgo,
        consecutive_errors: 3,
        next_eligible_at: fourDaysAgo + DAY_MS,
        run_count: 9,
        error_count: 3,
        last_error: 'boom',
      }),
    };
    const scheduler = new Scheduler({ persistJobState: true, persistBrain: brain });
    scheduler.register(productionMaintenanceJob('helper-rules-probe', DAY_MS, () => {}));

    assert.equal(
      scheduler.getState('helper-rules-probe').lastSuccessAt,
      null,
      'consecutive_errors > 0 means the stored finish was not a success',
    );
    // No success on record reads as "clock started at boot" (getJobsStaleness's
    // documented fallback), and this scheduler has just booted.
    assert.equal(scheduler.getJobsStaleness({ nowMs }).count, 0);
  });

  test('sub-tick jobs in a size-1 pool are exactly the two allow-listed pollers', () => {
    const allowed = new Map([
      ['brain-clock-seed', 'no-op unless a clock seed is in flight; keeps pool/interval/priority — '
        + 'the least-recently-run tie-break, not a reshuffle, ends the starvation'],
      ['brain-join-import', 'no-op unless a brain join is in flight; keeps pool/interval/priority — '
        + 'the least-recently-run tie-break, not a reshuffle, ends the starvation'],
    ]);
    const { subTickJobs, poolLimits } = scanAgentRegistrations();

    assert.deepEqual(
      [...poolLimits].filter(([, limit]) => limit === 1).map(([pool]) => pool).sort(),
      ['checkpoint', 'embedding', 'maintenance', 'task'],
      'the repo top-level pool sizes moved — re-derive the sub-tick set in this test',
    );
    const found = subTickJobs.map((job) => job.name).sort();
    assert.deepEqual(
      found,
      [...allowed.keys()].sort(),
      `a scheduler.register() in ${AGENT_DIR}/agent.js with intervalMs <= 5000 landed in a size-1 pool. `
        + 'It starves every equal-priority job behind it. Allow-list it here with a reason '
        + `and prove fairness, or move it out of the size-1 pool. Found: ${JSON.stringify(subTickJobs)}`,
    );
    for (const job of subTickJobs) {
      assert.ok(String(allowed.get(job.name) || '').length > 20, `allow-list entry for "${job.name}" needs a reason`);
    }
  });
});

/**
 * Parse every `scheduler.register({...})` in packages/agent/agent.js out of the source
 * text: name, pool and the numeric value of its intervalMs expression.
 * `clampInterval(value, fallback)` resolves to its fallback (the production
 * config that could lower it is not read here — the registry's job is to catch
 * a new sub-tick registration at the source level; a sub-tick config override
 * of an already-registered job is a config question, not this test's).
 *
 * An intervalMs expression this cannot evaluate fails the test loudly rather
 * than being silently skipped: fail-closed is the point of a registry test.
 */
function scanAgentRegistrations() {
  const agentSource = fs.readFileSync(path.join(__dirname, '..', 'agent.js'), 'utf8');
  const poolLimits = new Map();
  const poolsMatch = /pools:\s*\{([^}]*)\}/.exec(agentSource);
  assert.ok(poolsMatch, 'could not find the Scheduler pools literal in agent.js');
  for (const entry of poolsMatch[1].split(',')) {
    const [rawName, rawLimit] = entry.split(':');
    if (!rawName || rawLimit === undefined) continue;
    poolLimits.set(rawName.trim(), Number(rawLimit));
  }
  assert.ok(poolLimits.get('maintenance') === 1, 'agent.js maintenance pool is no longer size 1 — re-check');

  const subTickJobs = [];
  // Same block idiom as tests/scheduler-descriptor-contract.test.js: a
  // top-level `scheduler.register({ ... \n  });` call, indented by exactly two
  // spaces at its close (nested object literals sit deeper).
  const blocks = [...agentSource.matchAll(/scheduler\.register\(\{([\s\S]*?)\n  \}\);/g)].map((m) => m[1]);
  assert.ok(blocks.length >= 15, `expected the agent.js job registrations, found ${blocks.length}`);
  for (const block of blocks) {
    const name = /\bname:\s*'([^']+)'/.exec(block);
    const pool = /\bpool:\s*'([^']+)'/.exec(block);
    const interval = /\bintervalMs:\s*([^\n]+)/.exec(block);
    assert.ok(name && interval, `unparsed scheduler.register block:\n${block.slice(0, 200)}`);
    const limit = pool ? poolLimits.get(pool[1]) : undefined;
    if (limit !== 1) continue; // no pool, or a multi-slot pool: no starvation of that kind
    const intervalMs = evalIntervalMs(interval[1], name[1]);
    if (intervalMs <= 5000) subTickJobs.push({ name: name[1], pool: pool[1], intervalMs });
  }
  return { subTickJobs, poolLimits };
}

function evalIntervalMs(rawExpression, jobName) {
  const expression = rawExpression.split('//')[0].replace(/,\s*$/, '').trim();
  // clampInterval(value, fallback) -> fallback (see the doc comment above).
  const clampInterval = (value, fallback) => fallback;
  const config = {};
  let value;
  try {
    // eslint-disable-next-line no-new-func -- evaluates the numeric interval expression read from our own agent.js
    value = new Function('clampInterval', 'config', `return (${expression});`)(clampInterval, config);
  } catch (err) {
    throw new Error(`could not evaluate intervalMs for "${jobName}" (${expression}): ${err.message}`);
  }
  assert.ok(Number.isFinite(value), `intervalMs for "${jobName}" did not evaluate to a number: ${expression}`);
  return value;
}
