'use strict';

// A skill archived as `disk_gone` can no longer run, so a job still bound to it
// (action_kind 'skill' + action_ref '<skill name>') would fail on every tick with
// `Skill "<name>" not found`. Pause those jobs with the store's own contract
// (brain/job-store.js updateJob: enabled 0 + paused_reason 'disk_gone' — the same
// state the Jobs API's PATCH {enabled:false} writes, so the UI's badge and the
// scheduler's due filter both see it).
//
// Pure: returns the updateJob operations; callers apply them next to the skill
// archive writes (api-memda.js syncOwnedSkillsForApi → writeBrain('updateJob'),
// agent.js syncOwnedSkills → brain.updateJob).
//
// Retargeted from the legacy `tasks` table (where the
// state was status 'paused' + next_run_at null). The detection is unchanged —
// an archived-as-`disk_gone` skill name that a live binding still references.
const ORPHAN_PAUSE_REASON = 'disk_gone';

function planOrphanTaskPauses({ archive = [], jobs = [], now } = {}) {
  const goneNames = new Set(
    archive.filter(op => op && op.reason === ORPHAN_PAUSE_REASON).map(op => String(op.name)),
  );
  if (goneNames.size === 0) return [];
  const pausedAt = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const operations = [];
  for (const job of jobs) {
    if (!job || job.action_kind !== 'skill' || !job.action_ref) continue;
    if (!goneNames.has(String(job.action_ref))) continue;
    // A job the owner already disabled is left exactly as it is: the pause is a
    // repair, not a state change the owner asked for.
    if (!job.enabled) continue;
    operations.push({
      id: job.id,
      name: job.name,
      skill: String(job.action_ref),
      changes: {
        enabled: 0,
        paused_reason: ORPHAN_PAUSE_REASON,
        paused_at_ms: pausedAt,
      },
    });
  }
  return operations;
}

module.exports = { planOrphanTaskPauses, ORPHAN_PAUSE_REASON };
