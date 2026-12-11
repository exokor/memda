'use strict';

// The data migration half of migration 91 —
// brain/job-store.js migrateLegacyScheduledWork. It turns the two legacy scheduling
// records (the `tasks` rows loops/tasks.js ran, the `skills` interval rows
// skills/skill-planner.js ran) into `jobs` rows, once, idempotently, without
// touching the legacy rows.
//
// The fixture is SYNTHETIC and shaped like a migration table of legacy rows:
// 11 migratable tasks + 1 interval skill → 12 jobs, 5 enabled — plus the rows
// that must NOT become jobs (chat-app-backed, completed/failed, the internal
// scheduler skill, a task whose schedule does not parse). Titles here are
// generic on purpose, so no real task title is needed.
//
// The `tasks` / `skills` DDL mirrors the brain's schema (read-only
// `.schema` dump) so the fixture columns are the ones the migration actually reads.
// The jobs DDL is not copied — it comes from MIGRATIONS[91] itself, exactly as it
// does on a real upgrade.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const createMigrationsModule = require('../brain/migrations.js');
const createJobStoreModule = require('../brain/job-store.js');

const noop = () => {};
const migrations = createMigrationsModule({
  backfillChatMessageParents: noop,
  backfillDefaultBenchmarkProvidersForDb: noop,
  backfillOllamaCodingModelCapabilitiesForDb: noop,
  detectRuleHostHygiene: () => null,
  pruneUnsupportedCloudModelRegistryRowsForDb: noop,
  sweepModelRegistryAnomalies: noop,
  ensureMemorySourceUniqueIndex: noop,
});

// ── The migration-shaped fixture ───────────────────────────────────────────
// status pending → enabled; status paused → enabled=0, paused_reason='user'.
const MIGRATABLE_TASKS = [
  // 4 pending tasks: 1 skill-backed (the daily-briefing row), 3 prompt.
  { id: 'task-briefing', title: 'Daily Briefing', description: 'Summarize the day.', status: 'pending', type: 'recurring', schedule: 'daily at 07:00', skill: 'daily-briefing', next_run_at: '2026-10-17 07:00:00' },
  { id: 'task-followups', title: 'Follow-up Sweep', status: 'pending', type: 'recurring', schedule: 'weekly on monday at 08:00' },
  { id: 'task-decision-log', title: 'Decision Log', status: 'pending', type: 'recurring', schedule: 'weekly on friday at 17:00' },
  { id: 'task-digest-b', title: 'Weekly Digest B', status: 'pending', type: 'recurring', schedule: 'daily at 09:00' },
  // 4 paused recurring prompts.
  { id: 'task-eod', title: 'End-of-Day Digest', status: 'paused', type: 'recurring', schedule: 'daily at 18:00' },
  { id: 'task-digest-a', title: 'Weekly Digest A', status: 'paused', type: 'recurring', schedule: 'weekly on monday at 09:00' },
  { id: 'task-reflection', title: 'Weekly Reflection', status: 'paused', type: 'recurring', schedule: 'weekly on friday at 16:00' },
  { id: 'task-garden-log', title: 'Garden Log', status: 'paused', type: 'recurring', schedule: 'weekly on tuesday at 10:00' },
  // 2 paused one-shots (no schedule; the instant comes from due_at).
  { id: 'task-gap-finder', title: 'Knowledge Gap Finder', status: 'paused', type: 'once', due_at: '2026-11-01 15:00:00' },
  { id: 'task-meeting-cleanup', title: 'Meeting Cleanup', status: 'paused', type: 'once', due_at: '2026-11-02 15:00:00' },
  // 1 paused skill on an interval.
  { id: 'task-calendar', title: 'Calendar Sync', status: 'paused', type: 'recurring', schedule: 'every 30m', skill: 'calendar-sync' },
];

// Rows that must NOT become jobs, each for a different reason.
const NON_MIGRATABLE_TASKS = [
  { id: 'task-slack-sync', title: 'Slack: Conversation Sync', status: 'paused', type: 'recurring', schedule: 'every 15m', skill: 'conversation-sync' }, // title prefix
  { id: 'task-slack-mentions', title: 'Slack: Mentions', status: 'paused', type: 'recurring', schedule: 'every 15m', skill: 'slack-mentions' }, // both
  { id: 'test-slack-1', title: 'fixture row', status: 'pending', type: 'recurring', schedule: 'every 15m', skill: 'slack-mentions' }, // skill list, legacy fixture row
  { id: 'task-done', title: 'Completed One-shot', status: 'completed', type: 'once', due_at: '2026-09-01 10:00:00' }, // already finished
  { id: 'task-failed', title: 'Failed One-shot', status: 'failed', type: 'once', due_at: '2026-09-02 10:00:00' }, // terminal
  { id: 'task-bad-schedule', title: 'Unparseable Schedule', status: 'pending', type: 'recurring', schedule: 'whenever I feel like it' },
  { id: 'task-no-schedule', title: 'No Schedule', status: 'pending', type: 'recurring', schedule: '' },
];

const LEGACY_SKILLS = [
  // Already migrated through task-briefing: the duplicate-guard row — exactly one
  // job references morning-briefing.
  { name: 'daily-briefing', enabled: 1, trigger_type: 'interval', trigger_config: JSON.stringify({ interval_ms: 86_400_000 }) },
  // The one skill that does migrate.
  { name: 'model-trainer', enabled: 1, trigger_type: 'interval', trigger_config: JSON.stringify({ interval_ms: 604_800_000 }) },
  // Internal maintenance: stays a scheduler job registered in agent.js, not a user job.
  { name: 'model-facts-sync', enabled: 1, trigger_type: 'interval', trigger_config: JSON.stringify({ interval_ms: 3_600_000 }) },
  { name: 'webhook-thing', enabled: 1, trigger_type: 'webhook', trigger_config: '{}' },
  { name: 'disabled-interval', enabled: 0, trigger_type: 'interval', trigger_config: JSON.stringify({ interval_ms: 60_000 }) },
];

const TASKS_DDL = `
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT,
    status TEXT DEFAULT 'pending', priority TEXT DEFAULT 'normal', type TEXT DEFAULT 'once',
    schedule TEXT, due_at TEXT, started_at TEXT, completed_at TEXT, result TEXT, error TEXT,
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')),
    execution TEXT, script TEXT, next_run_at TEXT, last_run_at TEXT, run_count INTEGER DEFAULT 0,
    checkpoint TEXT, skill TEXT, skill_config TEXT, source TEXT DEFAULT 'system', source_ref TEXT
  )`;

const SKILLS_DDL = `
  CREATE TABLE skills (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, description TEXT, tool_definitions TEXT,
    trigger_type TEXT DEFAULT 'interval', trigger_config TEXT, prompt_template TEXT,
    enabled INTEGER DEFAULT 1, success_count INTEGER DEFAULT 0, failure_count INTEGER DEFAULT 0,
    last_run TEXT, last_result TEXT, created_at TEXT DEFAULT (datetime('now'))
  )`;

function seedLegacyRows(d) {
  const insertLegacyTask = d.prepare(`
    INSERT INTO tasks (id, title, description, status, type, schedule, due_at, created_at, skill)
    VALUES (@id, @title, @description, @status, @type, @schedule, @due_at, '2026-01-01 00:00:00', @skill)`);
  for (const row of [...MIGRATABLE_TASKS, ...NON_MIGRATABLE_TASKS]) {
    insertLegacyTask.run({
      description: null, schedule: null, due_at: null, skill: null, ...row,
    });
  }
  const insertSkill = d.prepare(`
    INSERT INTO skills (id, name, trigger_type, trigger_config, enabled)
    VALUES (@id, @name, @trigger_type, @trigger_config, @enabled)`);
  for (const row of LEGACY_SKILLS) insertSkill.run({ id: `sk_${row.name}`, ...row });
}

/** A legacy brain: the two old records seeded, then the real migration over them. */
function migrateFixture() {
  const d = new Database(':memory:');
  d.exec(TASKS_DDL);
  d.exec(SKILLS_DDL);
  seedLegacyRows(d);
  migrations.MIGRATIONS[91](d);
  return d;
}

let db;

before(() => { db = migrateFixture(); });
after(() => { db.close(); });

function jobs() {
  return db.prepare('SELECT * FROM jobs ORDER BY name').all();
}

function jobByLegacyRef(ref) {
  return db.prepare('SELECT * FROM jobs WHERE legacy_ref = ?').get(ref);
}

describe('migration 91 maps the legacy rows', () => {
  it('yields exactly the expected job set: 12 jobs, 5 enabled', () => {
    assert.equal(jobs().length, 12);
    assert.equal(jobs().filter((job) => job.enabled === 1).length, 5);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM job_runs').get().n, 0, 'a migration creates no run history');
  });

  it('every job is marked migrated, with a legacy_ref pointing at the row it came from', () => {
    for (const job of jobs()) {
      assert.equal(job.source, 'migrated');
      assert.match(job.legacy_ref, /^(task|skill):/);
      assert.equal(job.consecutive_failures, 0);
      assert.equal(job.probe_attempts, 0);
      assert.ok(job.next_run_at_ms > 0, 'every migrated job has a materialized next occurrence');
      assert.ok(job.timeout_ms >= 1000);
    }
    assert.equal(jobs().filter((job) => job.legacy_ref.startsWith('skill:')).length, 1);
    assert.equal(jobs().filter((job) => job.legacy_ref.startsWith('task:')).length, 11);
  });

  it('maps a pending skill task to an enabled inbox skill job, prompt untouched', () => {
    const job = jobByLegacyRef('task:task-briefing');
    assert.equal(job.name, 'Daily Briefing');
    assert.equal(job.action_kind, 'skill');
    assert.equal(job.action_ref, 'daily-briefing');
    assert.equal(job.prompt, null);
    assert.equal(job.trigger_kind, 'calendar');
    assert.equal(job.trigger_spec, 'daily at 07:00');
    assert.equal(job.enabled, 1);
    assert.equal(job.paused_reason, null);
    assert.equal(job.delivery, 'inbox');
  });

  it('maps a pending prompt task to an enabled inbox job whose prompt carries the description', () => {
    const job = jobByLegacyRef('task:task-briefing');
    assert.equal(job.prompt, null, 'a skill job carries no prompt');

    const briefed = jobByLegacyRef('task:task-digest-b');
    assert.equal(briefed.action_kind, 'prompt');
    assert.equal(briefed.action_ref, null);
    assert.equal(briefed.trigger_kind, 'calendar');
    assert.equal(briefed.trigger_spec, 'daily at 09:00');
    assert.equal(briefed.delivery, 'inbox');
    assert.match(briefed.prompt, /^\[TASK\] Weekly Digest B/);
    assert.match(briefed.prompt, /background task/);
  });

  it('carries the task description into the prompt the user will see', () => {
    const job = jobByLegacyRef('task:task-briefing');
    assert.equal(job.action_kind, 'skill');
    const described = db.prepare("SELECT prompt FROM jobs WHERE legacy_ref = 'task:task-followups'").get();
    assert.equal(described.prompt.includes('Follow-up Sweep'), true);
    assert.equal(described.prompt.includes('\n\n'), true, 'title and body are separate paragraphs');
  });

  it('maps a paused task to a disabled job with paused_reason=user', () => {
    for (const ref of ['task:task-eod', 'task:task-digest-a', 'task:task-reflection', 'task:task-garden-log', 'task:task-calendar']) {
      const job = jobByLegacyRef(ref);
      assert.ok(job, `${ref} should have been migrated`);
      assert.equal(job.enabled, 0, `${ref} was paused`);
      assert.equal(job.paused_reason, 'user');
      assert.equal(job.paused_at_ms, null);
    }
    assert.equal(jobByLegacyRef('task:task-calendar').action_kind, 'skill');
    assert.equal(jobByLegacyRef('task:task-calendar').action_ref, 'calendar-sync');
    assert.equal(jobByLegacyRef('task:task-calendar').trigger_kind, 'interval');
    assert.equal(jobByLegacyRef('task:task-calendar').trigger_spec, 'every 30m');
  });

  it('maps a paused one-shot to a disabled `once` job dated from due_at', () => {
    const job = jobByLegacyRef('task:task-gap-finder');
    assert.equal(job.trigger_kind, 'once');
    assert.equal(job.enabled, 0);
    assert.equal(job.paused_reason, 'user');
    assert.equal(job.trigger_spec, new Date(Date.parse('2026-11-01T15:00:00Z')).toISOString(), 'sqlite UTC text is normalized to an ISO instant');
    assert.equal(job.next_run_at_ms, Date.parse('2026-11-01T15:00:00Z'));
  });

  it('maps an enabled interval skill to an enabled SILENT skill job', () => {
    const job = jobByLegacyRef('skill:model-trainer');
    assert.equal(job.name, 'model-trainer');
    assert.equal(job.action_kind, 'skill');
    assert.equal(job.action_ref, 'model-trainer');
    assert.equal(job.trigger_kind, 'interval');
    assert.equal(job.trigger_spec, 'every 604800s');
    assert.equal(job.enabled, 1);
    assert.equal(job.delivery, 'silent', 'a plain interval skill was never delivered to the inbox');
    assert.equal(job.prompt, null);
  });
});

describe('the rows that must NOT be migrated', () => {
  it('does not migrate Slack-backed tasks, whether by skill or by title prefix', () => {
    assert.equal(jobByLegacyRef('task:task-slack-sync'), undefined, 'title prefix "Slack:" is enough');
    assert.equal(jobByLegacyRef('task:task-slack-mentions'), undefined);
    assert.equal(jobByLegacyRef('task:test-slack-1'), undefined, 'a legacy fixture row is not resurrected');
    assert.equal(jobs().filter((job) => String(job.action_ref || '').includes('slack')).length, 0);
    assert.equal(jobs().filter((job) => String(job.prompt || '').includes('slack-mentions')).length, 0);
  });

  it('does not migrate completed or failed rows, unparseable schedules, or a recurring row with no schedule', () => {
    assert.equal(jobByLegacyRef('task:task-done'), undefined);
    assert.equal(jobByLegacyRef('task:task-failed'), undefined);
    assert.equal(jobByLegacyRef('task:task-bad-schedule'), undefined);
    assert.equal(jobByLegacyRef('task:task-no-schedule'), undefined);
  });

  it('does not migrate the internal scheduler skill, a webhook trigger, or a disabled skill', () => {
    assert.equal(jobByLegacyRef('skill:model-facts-sync'), undefined, 'model-facts-sync stays an agent.js scheduler job');
    assert.equal(jobByLegacyRef('skill:webhook-thing'), undefined);
    assert.equal(jobByLegacyRef('skill:disabled-interval'), undefined);
  });

  it('migrates the daily-briefing skill exactly once — through the task that already owns it', () => {
    const owning = jobs().filter((job) => job.action_ref === 'daily-briefing');
    assert.equal(owning.length, 1);
    assert.equal(owning[0].legacy_ref, 'task:task-briefing', 'the task wins; the interval skill row is skipped');
  });
});

describe('idempotence and legacy rows', () => {
  it('a second migration run inserts nothing and reports every row as skipped', () => {
    const before = jobs();
    const second = createJobStoreModule.migrateLegacyScheduledWork(db, { now: () => Date.parse('2026-10-18T00:00:00Z') });
    // 19 = the 12 rows the first run already migrated + the 7 that are never
    // migratable. Nothing new is inserted either way.
    assert.deepEqual(second, { tasks: 0, skills: 0, skipped: 19 });
    assert.deepEqual(jobs(), before, 'no row changed, no row was added');
  });

  it('re-running MIGRATIONS[91] over the migrated handle is a no-op', () => {
    const before = jobs();
    migrations.MIGRATIONS[91](db);
    migrations.MIGRATIONS[91](db);
    assert.deepEqual(jobs(), before);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM job_runs').get().n, 0);
  });

  it('leaves every legacy row exactly as it was', () => {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, MIGRATABLE_TASKS.length + NON_MIGRATABLE_TASKS.length);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM skills').get().n, LEGACY_SKILLS.length);
    for (const row of [...MIGRATABLE_TASKS, ...NON_MIGRATABLE_TASKS]) {
      const stored = db.prepare('SELECT title, status, type, schedule, due_at, skill FROM tasks WHERE id = ?').get(row.id);
      assert.deepEqual(stored, {
        title: row.title,
        status: row.status,
        type: row.type,
        schedule: row.schedule === undefined ? null : row.schedule,
        due_at: row.due_at === undefined ? null : row.due_at,
        skill: row.skill === undefined ? null : row.skill,
      });
    }
    for (const row of LEGACY_SKILLS) {
      const stored = db.prepare('SELECT name, enabled, trigger_type, trigger_config FROM skills WHERE name = ?').get(row.name);
      assert.deepEqual(stored, { name: row.name, enabled: row.enabled, trigger_type: row.trigger_type, trigger_config: row.trigger_config });
    }
  });

  it('a fresh install with no legacy tables migrates nothing and does not throw', () => {
    const fresh = new Database(':memory:');
    const result = migrations.MIGRATIONS[91](fresh);
    assert.equal(result, undefined, 'the migration is a DDL/data statement, not a report');
    assert.equal(fresh.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0);
    fresh.close();
  });
});
