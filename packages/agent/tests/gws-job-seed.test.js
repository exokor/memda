'use strict';

// `ensureGwsWorkspaceJobSeed` — Google Workspace sync on the jobs engine.
//
// Three things are pinned here, all against a REAL pre-migrated brain
// (tests/helpers/temp-brain-db.js `cloneDb`, the shared fixture — no network, no
// LLM, no live brain):
//
//   A. the seed's shape on a FRESH install, its injected-clock `next_run_at_ms`,
//      and its idempotence;
//   B. the breaker hand-back: a `skills` row the deleted legacy breaker disabled
//      (`auto_disabled_reason='consecutive_failures'`) is re-enabled once, and an
//      OWNER-disabled row (reason NULL) is never touched;
//   C. one schedule per skill, whoever wrote it: an existing jobs row naming the
//      skill wins and the ensure steps aside — and the boot `ensures`
//      entry / migration 94 both reach the same function (the wiring that makes
//      this true on a fresh install AND on an already-upgraded hub brain).
//
// Unit tier by classification: the brain comes from the shared fixture, so this
// file names no `better-sqlite3` require, no `../brain`, no child process.
//
// The `skills` rows are written by the test, not read from the tree: a fresh
// install has no `skills` row for a bundled skill (the sync creates those), which
// is exactly the hub shape this seed has to repair.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const migrationsFactory = require('../brain/migrations');
const { ensureGwsWorkspaceJobSeed, GWS_JOB_ID } = migrationsFactory;
const { GWS_JOB_SEED_VERSION_KEY, GWS_JOB_SEED_VERSION } = require('../brain/gws-job-handback');
const { brainSchemaEnsures } = require('../brain/schema-ensures');
const { KIND_LIST } = require('../connections/probe');
const { normalizeSkillSchedule } = require('../skills/skill-schedule');
const { findSkill } = require('../skills/skill-loader');
const { cloneDb } = require('./helpers/temp-brain-db');

const ACTION_REF = 'gws-workspace';
const SEED_INTERVAL_MS = 30 * 60 * 1000;
const SEED_DELAY_MS = 2 * 60 * 1000;
const FIXED_NOW = Date.parse('2026-11-15T12:00:00Z');

let dir;
let db;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gws-job-seed-'));
  db = cloneDb(dir, { name: 'brain.db' });
});

after(() => {
  try { if (db) db.close(); } catch { /* expected: the fixture handle may already be released */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

const jobRows = () => db.prepare('SELECT * FROM jobs WHERE action_ref = ? ORDER BY id').all(ACTION_REF);
const jobCount = () => db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE action_ref = ?').get(ACTION_REF).n;
const skillRow = () => db.prepare('SELECT * FROM skills WHERE name = ?').get(ACTION_REF);

function dropSeedRows() {
  db.exec(`DELETE FROM jobs WHERE action_ref = '${ACTION_REF}'`);
  db.exec(`DELETE FROM skills WHERE name = '${ACTION_REF}'`);
  // The hand-back is versioned, so clear the seed version too — otherwise a
  // preceding test's bump would make the next test's hand-back a no-op.
  db.exec(`DELETE FROM kv_store WHERE key = '${GWS_JOB_SEED_VERSION_KEY}'`);
}

const kvValue = (key) => {
  const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(key);
  return row ? row.value : null;
};

// A `jobs` row already in the state the jobs breaker leaves behind (job-store.js
// auto-disable) — the shape the boot seed has to repair.
function insertPausedJobRow({ pausedReason, failures = 0, probes = 0, pausedAtMs = null }) {
  db.prepare(
    `INSERT INTO jobs (id, name, action_kind, action_ref, config_json, trigger_kind, trigger_spec,
                       delivery, enabled, paused_reason, paused_at_ms, consecutive_failures, probe_attempts,
                       source, created_at_ms, updated_at_ms)
     VALUES (?, ?, 'skill', ?, '{}', 'interval', 'every 30m', 'silent', 0, ?, ?, ?, ?, 'system', ?, ?)`,
  ).run(GWS_JOB_ID, 'Google Workspace sync', ACTION_REF, pausedReason, pausedAtMs, failures, probes, FIXED_NOW, FIXED_NOW);
}

function insertSkillRow({ enabled, autoDisabledReason, autoDisabledAt = null, attempts = 0 }) {
  db.prepare(
    `INSERT INTO skills (id, name, description, enabled, auto_disabled_at, auto_disabled_reason, auto_disabled_attempts)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run('skill-gws-fixture', ACTION_REF, 'fixture row for the seed', enabled,
    autoDisabledAt, autoDisabledReason, attempts);
}

describe('ensureGwsWorkspaceJobSeed — the fresh-install seed', () => {
  test('a fresh brain carries exactly one system-gws-workspace job with the pinned shape', () => {
    const rows = jobRows();
    assert.equal(rows.length, 1, 'one schedule for the gws-workspace skill, and no more');

    const job = rows[0];
    assert.equal(job.id, GWS_JOB_ID);
    assert.equal(job.id, 'system-gws-workspace');
    assert.equal(job.name, 'Google Workspace sync');
    assert.equal(job.action_kind, 'skill', "the shape brain/job-store.js's own skill migration writes");
    assert.equal(job.action_ref, ACTION_REF);
    assert.equal(job.prompt, null, 'a skill job carries no prompt');
    assert.equal(job.config_json, '{}');
    assert.equal(job.trigger_kind, 'interval');
    assert.equal(job.trigger_spec, 'every 30m');
    assert.equal(job.delivery, 'silent');
    assert.equal(job.enabled, 1);
    // The sync's input is the Google credential, which lives on the node that has an
    // account — so the job declares 'host' and is never gated by the derivation home. The value
    // comes from the bundled skill's own frontmatter (skills/_bundled/gws-workspace/SKILL.md).
    assert.equal(job.placement, 'host');
    assert.equal(job.timeout_ms, 600000, 'MAX_SKILL_DECLARED_TIMEOUT_MS — a full sync is minutes');
    assert.equal(job.source, 'system');
    assert.ok(Number.isFinite(job.next_run_at_ms));

    // `trigger_spec` is parsed by the shared schedule grammar, not by a second parser here.
    const parsed = normalizeSkillSchedule({ schedule: job.trigger_spec });
    assert.equal(parsed.kind, 'interval');
    assert.equal(parsed.intervalMs, SEED_INTERVAL_MS);

    // The connection gate names a kind the probe actually knows (connections/probe.js KIND_LIST);
    // 'gmail' additionally reads the SAME account store this skill walks, so the gate cannot
    // starve a run the skill itself would have made.
    assert.ok(KIND_LIST.includes(job.requires_connection), `${job.requires_connection} must be a probed kind`);
    assert.equal(job.requires_connection, 'gmail');

    // `action_ref` is the skill NAME jobs/job-runner.js resolves: runSkillJob → jobs/skill-executor.js
    // `findSkill(task.skill)` → runScriptSkill. Pinning the resolution here is what makes the row a
    // schedule for the bundled script skill rather than a name nothing can run.
    const skill = findSkill(job.action_ref);
    assert.ok(skill, `no skill named ${job.action_ref}`);
    assert.equal(skill.execution, 'script');
    // The seeded placement is the skill's OWN frontmatter declaration, parsed by the
    // one frontmatter parser — a cross-check that the row above was not hand-written here.
    assert.equal(skill.placement, 'host', 'SKILL.md declares placement: host');
    assert.equal(job.placement, skill.placement);
  });

  test('seeds from the injected clock and stays idempotent', () => {
    dropSeedRows();
    assert.equal(jobCount(), 0, 'the fixture starts from the hub shape: no gws schedule at all');

    const first = ensureGwsWorkspaceJobSeed(db, { now: () => FIXED_NOW });
    assert.deepEqual(first, { seeded: true, reason: 'seeded', id: GWS_JOB_ID });
    assert.equal(jobCount(), 1);
    assert.equal(jobRows()[0].next_run_at_ms, FIXED_NOW + SEED_DELAY_MS, 'first tick = seed time + 2 min');
    assert.equal(jobRows()[0].created_at_ms, FIXED_NOW);
    assert.equal(jobRows()[0].updated_at_ms, FIXED_NOW);

    const second = ensureGwsWorkspaceJobSeed(db, { now: () => FIXED_NOW + 60_000 });
    assert.equal(second.seeded, false);
    assert.equal(jobCount(), 1, 'a re-run never adds a second schedule');
    assert.equal(jobRows()[0].next_run_at_ms, FIXED_NOW + SEED_DELAY_MS, 'and never moves the existing one');
  });

  test('a seeded row still at placement NULL is handed the declaration once', () => {
    dropSeedRows();
    // The legacy shape: a jobs row for this skill that predates the declaration.
    db.prepare(
      `INSERT INTO jobs (id, name, action_kind, action_ref, config_json, trigger_kind, trigger_spec,
                         delivery, enabled, source, created_at_ms, updated_at_ms)
       VALUES (?, ?, 'skill', ?, '{}', 'interval', 'every 30m', 'silent', 1, 'system', ?, ?)`,
    ).run(GWS_JOB_ID, 'Google Workspace sync', ACTION_REF, FIXED_NOW, FIXED_NOW);
    assert.equal(jobRows()[0].placement, null, 'the fixture really starts undeclared');

    const result = ensureGwsWorkspaceJobSeed(db, { now: () => FIXED_NOW });
    assert.equal(result.seeded, false);
    assert.equal(result.reason, 'job_exists');
    assert.equal(jobRows()[0].placement, 'host', 'the declaration is backfilled onto the row');
    assert.equal(jobRows()[0].updated_at_ms, FIXED_NOW, 'the backfill does not rewrite the row\'s own history');

    // A value that is already set — by the owner or a later builder — is never overwritten.
    db.prepare('UPDATE jobs SET placement = ? WHERE id = ?').run('home', GWS_JOB_ID);
    ensureGwsWorkspaceJobSeed(db, { now: () => FIXED_NOW + 1000 });
    assert.equal(jobRows()[0].placement, 'home');
  });

  test('MEMDA_GWS_JOB_SEED=0 turns the seed off (the data still runs by default)', () => {
    dropSeedRows();
    const prior = process.env.MEMDA_GWS_JOB_SEED;
    process.env.MEMDA_GWS_JOB_SEED = '0';
    try {
      const skipped = ensureGwsWorkspaceJobSeed(db, { now: () => FIXED_NOW });
      assert.deepEqual(skipped, { seeded: false, reason: 'flag_disabled' });
      assert.equal(jobCount(), 0);
    } finally {
      if (prior === undefined) delete process.env.MEMDA_GWS_JOB_SEED;
      else process.env.MEMDA_GWS_JOB_SEED = prior;
    }
  });
});

describe('ensureGwsWorkspaceJobSeed — the breaker hand-back', () => {
  test("a row the legacy breaker disabled is re-enabled and handed to the jobs breaker", () => {
    dropSeedRows();
    insertSkillRow({ enabled: 0, autoDisabledReason: 'consecutive_failures', autoDisabledAt: '2026-09-19T23:22:20Z', attempts: 7 });

    const result = ensureGwsWorkspaceJobSeed(db, { now: () => FIXED_NOW });
    assert.equal(result.seeded, true, 'the same call that schedules the job repairs the skill row');

    const row = skillRow();
    assert.equal(row.enabled, 1);
    assert.equal(row.auto_disabled_reason, null);
    assert.equal(row.auto_disabled_at, null);
    assert.equal(row.auto_disabled_attempts, 0, 'the job breaker starts its own count, not the legacy one');
  });

  test('a row the OWNER disabled (reason NULL) is never touched', () => {
    dropSeedRows();
    insertSkillRow({ enabled: 0, autoDisabledReason: null });

    ensureGwsWorkspaceJobSeed(db, { now: () => FIXED_NOW });

    const row = skillRow();
    assert.equal(row.enabled, 0, 'enabled=0 with no auto-disabled reason is a deliberate choice');
    assert.equal(row.auto_disabled_reason, null);
    assert.equal(row.auto_disabled_attempts, 0);
  });

  test('a row disabled for another reason is left alone', () => {
    dropSeedRows();
    insertSkillRow({ enabled: 0, autoDisabledReason: 'deprecated' });

    ensureGwsWorkspaceJobSeed(db, { now: () => FIXED_NOW });

    const row = skillRow();
    assert.equal(row.enabled, 0);
    assert.equal(row.auto_disabled_reason, 'deprecated');
  });
});

describe('ensureGwsWorkspaceJobSeed — the jobs-breaker hand-back', () => {
  test('a jobs row the breaker auto-disabled is handed back exactly once, and the seed version records it', () => {
    dropSeedRows();
    insertPausedJobRow({ pausedReason: 'auto_disabled', failures: 10, probes: 3, pausedAtMs: FIXED_NOW });
    assert.equal(jobRows()[0].enabled, 0, 'the fixture really starts switched off');
    assert.equal(kvValue(GWS_JOB_SEED_VERSION_KEY), null, 'a pre-fix brain carries no seed version');

    ensureGwsWorkspaceJobSeed(db, { now: () => FIXED_NOW });

    const row = jobRows()[0];
    assert.equal(row.enabled, 1, 'the paused system job is handed back');
    assert.equal(row.consecutive_failures, 0, 'the failure count restarts');
    assert.equal(row.probe_attempts, 0, 'the probe count restarts');
    assert.equal(row.paused_reason, null);
    assert.equal(row.paused_at_ms, null);
    assert.equal(kvValue(GWS_JOB_SEED_VERSION_KEY), String(GWS_JOB_SEED_VERSION));
    assert.equal(GWS_JOB_SEED_VERSION, 2);
  });

  test('a second open is a no-op, and an owner-disabled row (or another pause reason) is never touched', () => {
    // (i) the job failed AGAIN on the new code → auto-disabled again; version 2 means no
    // second hand-back, so a crash-looping job cannot be silently re-armed forever.
    dropSeedRows();
    insertPausedJobRow({ pausedReason: 'auto_disabled', failures: 10 });
    ensureGwsWorkspaceJobSeed(db, { now: () => FIXED_NOW }); // first open: hands back, writes v2
    db.prepare(
      `UPDATE jobs SET enabled = 0, paused_reason = 'auto_disabled', paused_at_ms = ?, consecutive_failures = 10
        WHERE id = ?`,
    ).run(FIXED_NOW, GWS_JOB_ID);
    ensureGwsWorkspaceJobSeed(db, { now: () => FIXED_NOW + 60_000 }); // second open: no-op
    assert.equal(jobRows()[0].enabled, 0, 'the seed version already advanced — no second hand-back');
    assert.equal(jobRows()[0].paused_reason, 'auto_disabled');

    // (ii) the owner switched the job off (paused_reason NULL): never re-enabled, whatever the version.
    dropSeedRows();
    insertPausedJobRow({ pausedReason: null, failures: 4, probes: 0, pausedAtMs: null });
    ensureGwsWorkspaceJobSeed(db, { now: () => FIXED_NOW });
    const ownerRow = jobRows()[0];
    assert.equal(ownerRow.enabled, 0, 'enabled=0 with paused_reason NULL is a deliberate owner choice');
    assert.equal(ownerRow.paused_reason, null);
    assert.equal(ownerRow.consecutive_failures, 4, 'an owner-disabled row is left exactly as it was');

    // (iii) a different pause reason is not in the hand-back set either.
    dropSeedRows();
    insertPausedJobRow({ pausedReason: 'disabled', failures: 2 });
    ensureGwsWorkspaceJobSeed(db, { now: () => FIXED_NOW });
    assert.equal(jobRows()[0].enabled, 0);
    assert.equal(jobRows()[0].paused_reason, 'disabled');
  });

  test('an auto_disabled_exhausted row is in the hand-back set too', () => {
    dropSeedRows();
    insertPausedJobRow({ pausedReason: 'auto_disabled_exhausted', failures: 10, probes: 3, pausedAtMs: FIXED_NOW });

    ensureGwsWorkspaceJobSeed(db, { now: () => FIXED_NOW });

    const row = jobRows()[0];
    assert.equal(row.enabled, 1, 'a job stopped at probe exhaustion gets the one fresh attempt');
    assert.equal(row.paused_reason, null);
    assert.equal(row.probe_attempts, 0);
  });
});

describe('ensureGwsWorkspaceJobSeed — one schedule per skill', () => {
  test('an existing jobs row naming the skill wins; no second job is written', () => {
    dropSeedRows();
    db.prepare(
      `INSERT INTO jobs (id, name, action_kind, action_ref, config_json, trigger_kind, trigger_spec,
                         delivery, enabled, source, created_at_ms, updated_at_ms)
       VALUES (?, ?, 'skill', ?, '{}', 'interval', 'every 2h', 'silent', 1, 'user', ?, ?)`,
    ).run('job_owner_written', 'Owner-written gws sync', ACTION_REF, FIXED_NOW, FIXED_NOW);

    const result = ensureGwsWorkspaceJobSeed(db, { now: () => FIXED_NOW });

    assert.deepEqual(result, { seeded: false, reason: 'job_exists', id: 'job_owner_written' });
    const rows = jobRows();
    assert.equal(rows.length, 1, 'no duplicate schedule — that would double every sync');
    assert.equal(rows[0].id, 'job_owner_written');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE id = ?').get(GWS_JOB_ID).n, 0);
  });
});

describe('the wiring: boot ensures list + migration 94', () => {
  test('the ensures list carries the seed right after the slack seed, and it seeds a real brain', () => {
    const ensures = brainSchemaEnsures({
      conversationProjectionV2: { ensureConversationProjectionV2() {} },
      ensureModelFactsSeeded() {},
      ensureUsageSchema() {},
    });
    const labels = ensures.map((entry) => entry.label);
    // Migration 112 sits between the two seeds on purpose: the gws seed's INSERT names
    // `jobs.placement`, so the ALTER that adds it must already have run. The order is load-bearing,
    // so it is asserted rather than assumed.
    assert.equal(labels[labels.indexOf('slack-inbound-job-seed') + 1], 'task-routing-schema');
    assert.equal(labels[labels.indexOf('task-routing-schema') + 1], 'gws-workspace-job-seed',
      'a brand-new database runs `baseline + stamp`, so this list is the only path a fresh install has');

    const entry = ensures.find((candidate) => candidate.label === 'gws-workspace-job-seed');
    dropSeedRows();
    entry.run(db);
    assert.equal(jobCount(), 1);
    assert.equal(jobRows()[0].id, GWS_JOB_ID);
  });

  test('migration 94 seeds it too (a brain walking the ladder from < 94)', () => {
    const mod = migrationsFactory({});
    assert.equal(typeof mod.MIGRATIONS[94], 'function');
    assert.ok(mod.SCHEMA_VERSION >= 94);

    dropSeedRows();
    mod.MIGRATIONS[94](db);
    assert.equal(jobCount(), 1, 'migration 94 is the ladder-side caller of the same seed');
    assert.equal(jobRows()[0].id, GWS_JOB_ID);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id = 'system-slack-inbound'").get().n, 1,
      'the slack seed beside it is untouched');
  });
});
