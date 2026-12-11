'use strict';

// Job execution defaults — the LEAF module that holds the
// per-run execution budget constants and the task prompt builder.
//
// Why a leaf module:
//   1. `brain/job-store.js` is required by brain.js at module scope, BEFORE
//      brain.js assigns its own `module.exports` (brain.js:5345), so everything it
//      requires must not transitively reach brain.js. `jobs/job-runner.js` does
//      (lib/brain-service + loops/brain-write), which forced job-store's timeout
//      lookup to be a lazy `require('./job-runner')` and left a cycle in the
//      graph: brain.js -> brain/migrations.js -> brain/job-store.js ->
//      jobs/job-runner.js -> lib/brain-service.js -> ... -> brain.js. This module
//      requires nothing at all, so both sides may depend on it by design and that
//      cycle is gone.
//   2. It is also what keeps raw `jobs`/`job_runs` SQL out of the scheduler-worker
//      require graph: `jobs/job-runner.js` needs the prompt text and the timeout
//      defaults, not the store, so it no longer reaches `brain/job-store.js` — the
//      worker-job direct-write gate is satisfied with no exemption.
//
// House rule for this file: constants and pure functions only. No require() of
// brain.js, brain/**, loops/**, lib/brain-*, or jobs/job-runner.js — adding one
// re-opens either the cycle or the write gate.

// Moved from loops/tasks.js (:19) — the default per-run execution budget.
const DEFAULT_TASK_EXECUTION_TIMEOUT_MS = 120000;
// The ceiling a job may declare (loops/tasks.js:1012 MAX_SKILL_DECLARED_TIMEOUT_MS).
const MAX_TASK_EXECUTION_TIMEOUT_MS = 600000;
// A job may not be given a budget so small that the run is guaranteed to abort.
const MIN_TASK_EXECUTION_TIMEOUT_MS = 1000;

// Legacy aliases: the job record is the successor of the task record, so
// the constants keep the `_TASK_` spellings loops/tasks.js imported. (That module was
// deleted — the aliases stay because the `jobs` readers, the vocabulary
// and the migrated rows all still use this pair of names.)
const DEFAULT_JOB_TIMEOUT_MS = DEFAULT_TASK_EXECUTION_TIMEOUT_MS;
const MAX_JOB_TIMEOUT_MS = MAX_TASK_EXECUTION_TIMEOUT_MS;
const MIN_JOB_TIMEOUT_MS = MIN_TASK_EXECUTION_TIMEOUT_MS;

/**
 * The task prompt builder, moved verbatim from loops/tasks.js buildTaskPrompt.
 * loops/tasks.js re-exported it as `buildTaskPrompt`; that module was
 * deleted, so this is now the only definition. migrateLegacyScheduledWork
 * uses it to fill `jobs.prompt` for a migrated task so the prompt text a user
 * sees is unchanged.
 */
function buildJobPrompt(task) {
  let prompt = `[TASK] ${task.title}`;
  if (task.description) prompt += `\n\n${task.description}`;
  prompt += `\n\nThis is a background task. Complete it thoroughly using your tools. Provide a clear, actionable result.`;
  if (task.priority === 'urgent' || task.priority === 'high') {
    prompt += ` This is ${task.priority} priority.`;
  }
  return prompt;
}

module.exports = {
  DEFAULT_TASK_EXECUTION_TIMEOUT_MS,
  MAX_TASK_EXECUTION_TIMEOUT_MS,
  MIN_TASK_EXECUTION_TIMEOUT_MS,
  DEFAULT_JOB_TIMEOUT_MS,
  MAX_JOB_TIMEOUT_MS,
  MIN_JOB_TIMEOUT_MS,
  buildJobPrompt,
};
