'use strict';
/**
 * Scheduler boot-time stagger.
 *
 * Inspired by the upstream cron stagger helper -- without explicit
 * startDelayMs, every scheduler job fires on the first tick (5s after
 * boot) and races for the same pool slots. The test parses agent.js,
 * finds every scheduler.register({...}) block, and asserts:
 *
 *   1. Every job has an explicit startDelayMs
 *   2. No two jobs in the same `pool` share the same startDelayMs
 *      (collision = pool spike at that tick)
 *
 * This is a structural / regression-prevention test, not a runtime check.
 * It does not start the scheduler.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const AGENT_SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'agent.js'),
  'utf8'
);
// The memory maintenance jobs (`memory-consolidation`, `note-maintenance`) register from
// memory/memory-jobs.js — agent.js::main is at its function-size ceiling — so the stagger rules
// cover the registrations in BOTH files.
const MEMORY_JOBS_SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'memory', 'memory-jobs.js'),
  'utf8'
);

/**
 * Find every scheduler.register({ ... }) block and parse its top-level
 * properties via brace matching from the open brace.
 */
function extractRegisterBlocks(src) {
  const blocks = [];
  const opens = [];
  // Collect every match position via matchAll so we don't shadow exec semantics.
  for (const match of src.matchAll(/scheduler\.register\(\{/g)) {
    opens.push(match.index + match[0].length - 1);
  }
  for (const start of opens) {
    let depth = 0;
    let i = start;
    for (; i < src.length; i++) {
      const c = src[i];
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) continue;
    const body = src.slice(start, i + 1);
    blocks.push({
      raw: body,
      name: extractStringProp(body, 'name'),
      pool: extractStringProp(body, 'pool'),
      priority: extractNumProp(body, 'priority'),
      startDelayMs: extractNumProp(body, 'startDelayMs'),
      intervalMs: extractNumProp(body, 'intervalMs'),
    });
  }
  return blocks;
}

function extractStringProp(body, prop) {
  const re = new RegExp(`\\b${prop}\\s*:\\s*['"]([^'"]+)['"]`);
  const m = body.match(re);
  return m ? m[1] : null;
}

function extractNumProp(body, prop) {
  // Numeric literal, optionally a `N * M * ...` multiplication chain.
  const re = new RegExp(`\\b${prop}\\s*:\\s*([0-9_]+(?:\\s*\\*\\s*[0-9_]+)*)\\b`, 'm');
  const m = body.match(re);
  if (!m) return null;
  const parts = m[1].split('*').map(s => parseInt(s.replace(/_/g, '').trim(), 10));
  if (parts.some(Number.isNaN)) return null;
  return parts.reduce((a, b) => a * b, 1);
}

describe('agent.js scheduler stagger', () => {
  const blocks = extractRegisterBlocks(AGENT_SOURCE).concat(extractRegisterBlocks(MEMORY_JOBS_SOURCE));

  test('actual model-facts descriptor gates on the daemon env switch only', () => {
    const env = {};
    const block = blocks.find((row) => row.name === 'model-facts-sync');
    assert.ok(block, 'missing model-facts-sync descriptor');
    const descriptor = vm.runInNewContext(`(${block.raw})`, {
      clampInterval: (_value, fallback) => fallback,
      process: { env },
    }, { timeout: 1000 });
    assert.equal(descriptor.shouldRun(), true,
      'no skill row owns the model-facts cadence, so nothing but the env switch can stop the daemon');
    env.MEMDA_MODEL_FACTS_SYNC = '0';
    assert.equal(descriptor.shouldRun(), false);
  });

  // The dead, duplicate, shadow-training and low-value jobs were
  // removed. This is the exact production job set; adding or removing a job must edit this list.
  // The `tasks` and `skills` registrations were replaced by the ONE
  // `jobs` registration (jobs/job-runner.js runDueJobs), so the kept set loses
  // both names and gains `jobs`. The dead `initiative` registration is
  // deleted with loops/initiative.js.
  // `note-maintenance` joins the set — the daily agent-memory maintenance pass
  // (dedupe/merge; never a text write, never a delete), placement `home`. Two of the names below
  // (`memory-consolidation`, `note-maintenance`) register from memory/memory-jobs.js, the rest from
  // agent.js. Its start delay is 4 min 30 s (270000 ms): inside the 5-minute boot rule below, and
  // distinct from the other `llm_background` jobs (reflect 30 s, agent-benchmark 5 min,
  // weekly-eval-loop 10 min).
  const EXPECTED_JOBS = [
    'agent-benchmark', 'backfill', 'conversation-subscriber', 'daily-backup', 'ingest',
    'jobs', 'memory-consolidation', 'memory-judge', 'model-facts-sync', 'note-maintenance', 'reflect',
    'brain-retention', 'telemetry:cleanup', 'think', 'wal-checkpoint', 'weekly-eval-loop',
    'connections', 'helper-rules-probe', 'brain-clock-seed', 'brain-join-import',
    // The weekly owner-voice pair build. WORKER-ROUTED, so it registers from
    // memory/memory-jobs.js as a literal block (a descriptor call from memory/writing-pairs.js would be
    // invisible to this parser — which is how it was missing from this list).
    'writing-pairs-build',
  ].sort();
  const REMOVED_JOBS = [
    'brain-optimize', 'legacy-ctm-notice', 'layerb-sweep', 'listening:calendar-sync', 'listening:cleanup',
    'harvest', 'training', 'replay', 'conversation-projection-parity', 'dedup',
    'workflow-routing-suggestions', 'question-digest', 'initiative',
  ];

  test('the scheduler registers exactly the kept job set', () => {
    const names = blocks.map(b => b.name);
    assert.deepEqual([...names].sort(), EXPECTED_JOBS);
    assert.equal(new Set(names).size, names.length, 'no job is registered twice');
    for (const removed of REMOVED_JOBS) {
      assert.ok(!names.includes(removed), `${removed} must stay removed`);
    }
  });

  test('brain-retention runs daily (each table is its own short owner op, so no hourly sweep)', () => {
    const retention = blocks.find(b => b.name === 'brain-retention');
    assert.ok(retention, 'expected brain-retention scheduler job');
    assert.equal(retention.intervalMs, 24 * 60 * 60 * 1000);
    assert.match(retention.raw, /brainRetentionJob\(/, 'the job body runs the per-table owner-op sweep');
  });

  test('wal-checkpoint has its own size-1 scheduler pool, stays on the main thread, and is not a child-process lane', () => {
    const checkpoint = blocks.find(b => b.name === 'wal-checkpoint');
    assert.ok(checkpoint, 'expected wal-checkpoint scheduler job');
    assert.equal(checkpoint.pool, 'checkpoint', 'a long maintenance-pool job must not block the WAL checkpoint');
    assert.match(checkpoint.raw, /worker\s*:\s*false/);
    const poolsMatch = AGENT_SOURCE.match(/new Scheduler\(\{[\s\S]*?\bpools\s*:\s*\{([^}]*)\}/);
    assert.ok(poolsMatch, 'expected the scheduler pools map');
    assert.match(poolsMatch[1], /\bcheckpoint\s*:\s*1\b/);
    for (const other of blocks.filter(b => b.name !== 'wal-checkpoint')) {
      assert.notEqual(other.pool, 'checkpoint', `${other.name} must not share the checkpoint pool`);
    }
    const poolSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'runtime-worker-pool.js')));
    const lanes = poolSource.match(/const SCHEDULER_JOB_LANES = Object\.freeze\(\{([\s\S]*?)\}\);/);
    assert.ok(lanes, 'expected SCHEDULER_JOB_LANES');
    assert.ok(!/wal-checkpoint/.test(lanes[1]), 'wal-checkpoint runs on the main thread, not in a worker child');
  });

  test('every scheduler job declares an explicit startDelayMs', () => {
    const missing = blocks.filter(b => b.startDelayMs == null).map(b => b.name);
    assert.deepEqual(missing, [],
      `every scheduler job should declare startDelayMs to avoid boot-time pool contention; missing: ${missing.join(', ')}`);
  });

  test('no two jobs in the same pool share the same startDelayMs', () => {
    const byPool = new Map();
    for (const b of blocks) {
      if (!b.pool || b.startDelayMs == null) continue;
      if (!byPool.has(b.pool)) byPool.set(b.pool, new Map());
      const delays = byPool.get(b.pool);
      const prev = delays.get(b.startDelayMs);
      if (prev) {
        assert.fail(
          `pool="${b.pool}" has stagger collision: "${prev}" and "${b.name}" both at startDelayMs=${b.startDelayMs}`
        );
      }
      delays.set(b.startDelayMs, b.name);
    }
  });

  test('background LLM maintenance does not share the foreground LLM pool', () => {
    const byName = new Map(blocks.map(b => [b.name, b]));
    for (const name of ['think']) {
      assert.equal(byName.get(name)?.pool, 'llm', `${name} should keep foreground LLM capacity`);
    }
    for (const name of ['reflect', 'agent-benchmark', 'weekly-eval-loop']) {
      assert.equal(byName.get(name)?.pool, 'llm_background', `${name} should run in the background LLM lane`);
    }
  });

  // The separate `skills` registration (pool llm_background, lane 2,
  // priority 9, 65 s delay) was deleted along with runDueSkills; its work is now
  // a `jobs` row, and the ONE `jobs` registration carries the `tasks` lane.
  test('the jobs loop keeps the tasks lane: off the LLM pool, delayed, low priority', () => {
    const jobs = blocks.find(b => b.name === 'jobs');
    assert.ok(jobs, 'expected jobs scheduler job');
    assert.equal(jobs.pool, 'task');
    assert.equal(jobs.startDelayMs, 8000);
    assert.equal(jobs.priority, 4);
    assert.match(jobs.raw, /lane\s*:\s*1/);
    assert.match(jobs.raw, /workerTimeoutMs\s*:\s*schedulerJobsWorkerTimeoutMs/);
  });

  test('default scheduler worker budgets stay bounded for foreground responsiveness', () => {
    assert.match(
      AGENT_SOURCE,
      /const schedulerDefaultWorkerTimeoutMs = clampTimeoutMs\([\s\S]*?MEMDA_SCHEDULER_WORKER_TIMEOUT_MS[\s\S]*?120000[\s\S]*?\);/
    );
    assert.match(
      AGENT_SOURCE,
      /const schedulerJobsWorkerTimeoutMs = clampTimeoutMs\([\s\S]*?MEMDA_SCHEDULER_TASKS_WORKER_TIMEOUT_MS[\s\S]*?420000[\s\S]*?\);/
    );
    assert.match(
      AGENT_SOURCE,
      /const initialThinkTimeoutMs = clampTimeoutMs\([\s\S]*?MEMDA_INITIAL_THINK_WORKER_TIMEOUT_MS[\s\S]*?60000[\s\S]*?\);/
    );
  });

  test('heavy eval jobs are opt-in and do not run by default', () => {
    const byName = new Map(blocks.map(b => [b.name, b]));
    assert.match(AGENT_SOURCE, /function heavyEvalJobsEnabled/);
    assert.match(byName.get('agent-benchmark')?.raw || '', /if \(!heavyEvalJobsEnabled\(\)\) return false/);
    assert.match(byName.get('weekly-eval-loop')?.raw || '', /return heavyEvalJobsEnabled\(\) && new Date\(\)\.getDay\(\) === 0/);
  });

  test('all stagger values fall within the first 5 minutes of boot', () => {
    const FIVE_MIN = 5 * 60 * 1000;
    // Intentionally long deferrals: weekly-eval-loop and agent-benchmark are
    // weekly. Each is fine waiting >5min into boot because it would otherwise
    // dominate the LLM pool at startup. `writing-pairs-build` is weekly too (15 min), the same
    // rule — the descriptor has always carried that delay.
    const allowedLongDelays = new Set(['weekly-eval-loop', 'agent-benchmark', 'writing-pairs-build']);
    const tooLong = blocks.filter(
      b => b.startDelayMs != null
        && b.startDelayMs > FIVE_MIN
        && !allowedLongDelays.has(b.name)
    );
    assert.deepEqual(tooLong.map(b => b.name), [],
      `jobs with startDelayMs > 5min not in allowlist: ${tooLong.map(b => `${b.name}(${b.startDelayMs}ms)`).join(', ')}`);
  });
});
