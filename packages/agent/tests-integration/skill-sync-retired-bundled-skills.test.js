'use strict';

// The bundled skills `proactive-alerts` and
// `training-harvester` were deleted from skills/_bundled. A brain that installed them earlier
// still holds ENABLED interval rows for both. After the existing owned-skill sync
// (skills/skill-ownership.js planOwnedSkillSync, applied exactly as agent.js
// syncOwnedSkills() and api-memda.js syncOwnedSkillsForApi() apply it) neither is an enabled
// skill. No new retire mechanism was added: the planner's existing `disk_gone` archive
// operation covers a bundled skill whose directory vanished.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const { BUNDLED_DIR, loadSkillsFromDir } = require('../skills/skill-loader');
const { planOwnedSkillSync } = require('../skills/skill-ownership');
const { planOrphanTaskPauses } = require('../skills/orphan-task-pauses');

const RETIRED = ['proactive-alerts', 'training-harvester'];

describe('retired bundled skills are disabled by skill sync', () => {
  let dir;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-retired-bundled-skills-'));
    brain.closeDb();
    require('../tests/helpers/temp-brain-db').cloneDb(dir);
  });

  after(() => {
    brain.closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('the retired skills are no longer bundled', () => {
    for (const name of RETIRED) {
      assert.equal(fs.existsSync(path.join(BUNDLED_DIR, name)), false, `${name} directory must be gone`);
    }
    const bundledNames = loadSkillsFromDir(BUNDLED_DIR, 'bundled').map((skill) => skill.name);
    for (const name of RETIRED) assert.ok(!bundledNames.includes(name), `${name} must not load`);
  });

  it('a brain that had both enabled has neither enabled after sync, and kept skills stay enabled', () => {
    const entries = loadSkillsFromDir(BUNDLED_DIR, 'bundled');
    const kept = entries.find((entry) => entry.name === 'morning-briefing');
    assert.ok(kept, 'fixture needs a still-bundled interval skill');

    // The state an earlier release left behind: enabled rows pointing at the old bundled paths.
    for (const name of RETIRED) {
      brain.insertSkill({
        name,
        description: `Previously bundled ${name} skill`,
        trigger_type: 'interval',
        trigger_config: JSON.stringify({ interval_ms: name === 'proactive-alerts' ? 300000 : 86400000 }),
        prompt_template: `INTERNAL_SKILL:${name}`,
        execution: 'script',
        enabled: 1,
        import_source_tool: 'bundled',
        import_source_path: path.join(BUNDLED_DIR, name, 'SKILL.md'),
        import_content_hash: `old-${name}`,
      });
    }
    brain.insertSkill({
      name: 'morning-briefing',
      description: kept.description,
      trigger_type: 'interval',
      trigger_config: JSON.stringify({ interval_ms: 86400000 }),
      prompt_template: 'INTERNAL_SKILL:morning-briefing',
      execution: 'script',
      enabled: 1,
      import_source_tool: 'bundled',
      import_source_path: kept.filePath,
      import_content_hash: 'old-kept',
    });
    assert.deepEqual(
      brain.listSkills({ enabled: 1 }).map((row) => row.name).filter((name) => RETIRED.includes(name)).sort(),
      RETIRED,
      'precondition: both retired skills are enabled before sync',
    );

    const plan = planOwnedSkillSync({
      entries,
      dbRows: brain.listSkills({}),
      now: '2026-10-08T12:00:00.000Z',
    });
    assert.deepEqual(plan.archive.map((op) => [op.name, op.reason]).sort(), [
      ['proactive-alerts', 'disk_gone'],
      ['training-harvester', 'disk_gone'],
    ]);
    // Apply the plan exactly as agent.js syncOwnedSkills() does.
    for (const operation of plan.update) brain.updateSkill(operation.id, operation.changes);
    for (const operation of plan.archive) {
      brain.updateSkill(operation.id, {
        enabled: 0,
        archived_at: operation.archived_at,
        archive_reason: operation.reason,
        restore_enabled: operation.restore_enabled,
      });
    }

    // The first-run "Proactive Alerts" recurring JOB (and a job on a kept skill)
    // before sync. The orphan-pause repair is retargeted from the legacy
    // `tasks` table to `jobs`, but the detection (a `disk_gone` skill name a live
    // binding still references) is the same.
    const orphanJob = brain.createJob({
      name: 'Proactive Alerts', action_kind: 'skill', action_ref: 'proactive-alerts',
      trigger_kind: 'interval', trigger_spec: 'every 5m', enabled: 1, source: 'system',
    });
    const keptJob = brain.createJob({
      name: 'Morning Briefing', action_kind: 'skill', action_ref: 'morning-briefing',
      trigger_kind: 'calendar', trigger_spec: 'daily at 07:00', enabled: 1, source: 'system',
    });
    // A job the owner already paused must be left exactly as it is.
    const alreadyPaused = brain.createJob({
      name: 'Manually paused', action_kind: 'skill', action_ref: 'proactive-alerts',
      trigger_kind: 'interval', trigger_spec: 'every 5m', enabled: 0, source: 'system',
    });
    const pauses = planOrphanTaskPauses({
      archive: plan.archive,
      jobs: brain.listJobs({ includeDisabled: false }),
      now: Date.parse('2026-10-08T12:00:00.000Z'),
    });
    assert.deepEqual(pauses.map((op) => [op.id, op.skill]), [[orphanJob.id, 'proactive-alerts']]);
    for (const operation of pauses) brain.updateJob(operation.id, operation.changes);
    const orphanRow = brain.getJob(orphanJob.id);
    assert.equal(orphanRow.enabled, 0);
    assert.equal(orphanRow.paused_reason, 'disk_gone');
    assert.equal(
      brain.listJobs({ includeDisabled: false }).some((row) => row.id === orphanJob.id), false,
      'the scheduler due list no longer offers the orphan job',
    );
    assert.equal(brain.getJob(keptJob.id).enabled, 1, 'a job on a kept skill is untouched');
    assert.equal(brain.getJob(keptJob.id).paused_reason, null);
    assert.equal(brain.getJob(alreadyPaused.id).paused_reason, null, 'an already-disabled job is not re-labelled');
    assert.equal(
      brain.listJobs({ includeDisabled: false }).some((row) => row.id === alreadyPaused.id), false,
    );

    const enabledNames = brain.listSkills({ enabled: 1 }).map((row) => row.name);
    for (const name of RETIRED) {
      assert.ok(!enabledNames.includes(name), `${name} must not be enabled after sync`);
      const row = brain.listSkills({}).find((candidate) => candidate.name === name);
      assert.equal(row.enabled, 0);
      assert.equal(row.archive_reason, 'disk_gone');
      assert.ok(row.archived_at);
    }
    assert.ok(enabledNames.includes('morning-briefing'), 'a skill that is still bundled stays enabled');
  });
});
