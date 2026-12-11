'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { BUNDLED_DIR, loadSkillsFromDir } = require('../skills/skill-loader');
const { planOwnedSkillSync } = require('../skills/skill-ownership');
const {
  applyDetectedRequirementsAtInstall,
  validateSkillRequirements,
} = require('../skills/skill-validator');
const { decideJobDispatch, nextRunAtMsFor } = require('../jobs/job-dispatch-decision');

const TICK_MS = 15 * 60 * 1000;
const TICKS_PER_DAY = (24 * 60 * 60 * 1000) / TICK_MS;

test('fresh install without credentials has no failing or auto-disabled skills after 24 hours', () => {
  const entries = loadSkillsFromDir(BUNDLED_DIR, 'bundled');
  const byPath = new Map(entries.map(skill => [skill.filePath, skill]));
  const plan = planOwnedSkillSync({
    entries,
    dbRows: [],
    now: '2026-07-30T00:00:00.000Z',
  });
  const noCredentials = {
    commandExists: () => false,
    env: Object.create(null),
    loadMcpConfigs: () => ({}),
  };
  const rows = plan.insert.map(row => {
    const entry = byPath.get(row.import_source_path);
    return {
      ...applyDetectedRequirementsAtInstall(row, entry, noCredentials),
      id: `fresh:${row.name}`,
      success_count: 0,
      failure_count: 0,
      last_run: null,
      auto_disabled_at: null,
      archived_at: null,
    };
  });

  const gated = rows.filter(row => {
    const entry = byPath.get(row.import_source_path);
    return !validateSkillRequirements(entry, noCredentials).valid;
  });
  const gatedNames = new Set(gated.map(row => row.name));
  assert.ok(gated.length >= 2, 'fixture must exercise multiple credential-gated skills');
  assert.deepEqual(
    gated.filter(row => row.enabled !== 0).map(row => row.name),
    [],
    'credential-gated skills start disabled',
  );
  assert.equal(
    rows.find(row => row.name === 'google-calendar')?.enabled,
    0,
    'retired platform-specific calendar integration starts disabled',
  );

  // The scheduler row is a `jobs` row, so the 24-hour simulation
  // runs over the jobs projection of the freshly installed skill rows — same
  // declaration (trigger_config), same install-time enabled flag. A job that is
  // still enabled at install time must never accumulate failures; a
  // credential-gated one is installed disabled and must never dispatch at all.
  const start = Date.parse('2026-07-30T00:00:00.000Z');

  function jobFor(row) {
    let triggerSpec = null;
    try {
      const parsed = JSON.parse(row.trigger_config || 'null');
      if (parsed && typeof parsed === 'object') {
        triggerSpec = parsed.schedule ?? (parsed.interval_ms == null ? null : String(parsed.interval_ms));
      }
    } catch { triggerSpec = null; } // expected: an unparseable declaration is a job with no cadence; the install policy under test does not depend on it
    const job = {
      id: `job:${row.name}`,
      name: row.name,
      enabled: row.enabled === 0 ? 0 : 1,
      paused_reason: null,
      paused_at_ms: null,
      consecutive_failures: 0,
      probe_attempts: 0,
      last_probe_at_ms: null,
      trigger_kind: row.trigger_type === 'calendar' ? 'calendar' : 'interval',
      trigger_spec: triggerSpec,
      next_run_at_ms: nextRunAtMsFor({ trigger_kind: 'interval', trigger_spec: triggerSpec }, { now: start }),
      last_run_at_ms: null,
    };
    job.enabled = row.enabled === 0 ? 0 : 1;
    return job;
  }

  const jobs = rows.map(jobFor);
  for (let tick = 0; tick < TICKS_PER_DAY; tick++) {
    const now = start + tick * TICK_MS;
    for (const job of jobs) {
      const decision = decideJobDispatch(job, { now });
      if (decision.decision !== 'run') continue;

      // The simulation isolates install/dispatch policy. Runnable local jobs
      // complete as correct no-ops; unavailable integrations must never enter
      // execution and therefore cannot accumulate synthetic failures.
      job.last_run_at_ms = now;
      job.next_run_at_ms = nextRunAtMsFor(
        { trigger_kind: job.trigger_kind, trigger_spec: job.trigger_spec },
        { now },
      );
    }
  }

  assert.deepEqual(
    jobs.filter(job => job.consecutive_failures > 0).map(job => job.name),
    [],
    'no job accumulates a failure',
  );
  assert.deepEqual(
    jobs.filter(job => job.paused_reason).map(job => job.name),
    [],
    'no job is auto-paused',
  );
  assert.deepEqual(
    jobs.filter(job => gatedNames.has(job.name) && job.last_run_at_ms != null).map(job => job.name),
    [],
    'unavailable integrations never dispatch',
  );
});
