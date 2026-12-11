'use strict';

// Skill executor — the ONE task-skill code path.
//
// Moved here verbatim from `loops/tasks.js` `executeSkill`/`executeScript`
// (`loops/tasks.js:1020`/`:1077` at the base commit) so that a `jobs` row
// with `action_kind='skill'` runs a skill EXACTLY the way a migrated
// morning-briefing task ran it: `skills/script-skill-runner.runScriptSkill`
// with the child env `MEMDA_BRAIN_OPEN='readonly'`, the per-skill
// `timeout_ms` budget (capped at MAX_SKILL_DECLARED_TIMEOUT_MS) and the
// `skills.enabled = 0` refusal.
//
// Why this path and not `skills/skill-planner.js`'s dispatch path: the two
// differ for script skills. `loops/tasks.js:1020 executeSkill` hands the skill
// to `runScriptSkill` with `MEMDA_BRAIN_OPEN='readonly'` and a
// skill-declared `timeout_ms`; `runDueSkills` instead reaches
// `skills/skill-fallback.runSkillWithFallback` → the harness registry, i.e. a
// different executor with different timeouts and no readonly-brain env. The
// migrated morning-briefing task row ran through the FORMER, so the job runner
// must too.
//
// The per-task side effects the moved code reached directly — the in-process
// task log, the task checkpoint write-back and the child-process registry
// `stopTask` reads — are injections now (`options.log`, `options.onCheckpoint`,
// `options.onProcess`, `options.onClose`, `options.chatExecutor`). `loops/tasks.js`
// used to pass its own, keeping `runTaskById`/`getTaskLogs`/`stopTask`
// byte-for-byte identical; that module was deleted (and the `tasks.*`
// runtime-worker ops behind it), so jobs/job-runner.js is the only caller and
// passes no-ops.

const { spawn } = require('node:child_process');
const path = require('node:path');
const brain = require('../lib/brain-events').brainProxy; // lazy proxy, not require('../brain')
const { findSkill } = require('../skills/skill-loader');
const { homeDir, homeEnv } = require('@memda/shared/platform/fs-path.js');

const MEMDA_DIR = path.join(__dirname, '..');
const DEFAULT_TASK_KILL_GRACE_MS = 1500;

// A skill may declare its own execution budget (SKILL.md `timeout_ms`). This
// exists because the 30s script default is sized for cheap pollers, while a
// skill that generates an LLM reply needs minutes — the old
// behavior SIGTERM-killed it mid-reply on every real message while the inner
// chat budget (240s) never fit inside the outer 30s kill window.
const MAX_SKILL_DECLARED_TIMEOUT_MS = 600000;

// Moved verbatim from loops/tasks.js nonNegativeIntValue (:220) so the moved
// executor bodies keep byte-identical parsing (parseInt, not Number).
function clampInt(value, fallback, max = Number.POSITIVE_INFINITY) {
  const n = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(max, Math.max(0, n));
}

// Moved verbatim from loops/tasks.js createTaskTimeoutError (:226).
function createTaskTimeoutError(task, timeoutMs) {
  const title = task?.title ? ` "${String(task.title).slice(0, 120)}"` : '';
  const err = new Error(`Task${title} timed out after ${timeoutMs}ms`);
  err.code = 'MEMDA_TASK_TIMEOUT';
  err.timeoutMs = timeoutMs;
  err.taskId = task?.id || null;
  err.taskTitle = task?.title || null;
  return err;
}

function resolveScriptSkillTimeoutMs(skill, options = {}) {
  const declared = clampInt(skill?.timeout_ms, 0, MAX_SKILL_DECLARED_TIMEOUT_MS);
  if (declared > 0) return declared;
  return options.scriptTimeoutMs ?? options.timeoutMs;
}

const noop = () => {};

/**
 * Run a skill the way the task engine ran it.
 *
 * @param {string} taskId  run/task identity used by the injected hooks
 * @param {object} task    `{ skill, title, ... }` — `task.skill` names the skill
 * @param {object} options `{ timeoutMs, scriptTimeoutMs, chatTimeoutMs, killGraceMs,
 *                            taskTitle, log, onCheckpoint, onProcess, onClose, chatExecutor }`
 */
async function executeSkill(taskId, task, options = {}) {
  const log = options.log || noop;
  const skill = findSkill(task.skill);
  if (!skill) throw new Error(`Skill "${task.skill}" not found`);

  // A disabled skill must never execute. A disabled legacy
  // skill's recurring task kept running it every 30s
  // anyway (each run failing on the disabled skill's missing credentials), because
  // nothing between the task row and the runner consulted skills.enabled. findSkill()
  // reads SKILL.md off disk and never carries `enabled`, so the authority is the
  // skills table. The throw is how this function already reports every other refusal:
  // the caller's catch records it on the run, and the message carries the
  // `skill_disabled` reason. A skill with no row yet (disk-only) is not refused here.
  const skillRow = typeof brain.getSkillByName === 'function' ? brain.getSkillByName(task.skill) : null;
  if ((skillRow && !skillRow.enabled) || skill.enabled === 0 || skill.enabled === false) {
    throw new Error(`Skill "${skill.name}" is disabled (skill_disabled)`);
  }

  log(`Skill: ${skill.name} v${skill.version} (${skill.execution})`);

  if (skill.execution === 'script') {
    const { runScriptSkill } = require('../skills/script-skill-runner');
    return runScriptSkill(skill, task, {
      log: line => log(line),
      timeoutMs: resolveScriptSkillTimeoutMs(skill, options),
      killGraceMs: options.killGraceMs,
      onCheckpoint: checkpoint => (options.onCheckpoint || noop)(checkpoint),
      onProcess: child => (options.onProcess || noop)(child),
      onClose: child => (options.onClose || noop)(child),
    });
  }

  if (skill.execution === 'agent') {
    // Build a task-like object with skill instructions as the description
    const agentTask = {
      ...task,
      title: task.title || skill.name,
      description: skill.instructions || skill.description,
    };
    log('Agent skill: sending instructions to Claude...');
    const chatExecutor = options.chatExecutor;
    if (typeof chatExecutor !== 'function') {
      throw new Error(`Skill "${skill.name}" needs a chat executor (execution='agent')`);
    }
    return chatExecutor(taskId, agentTask, {
      ...options,
      timeoutMs: options.chatTimeoutMs ?? options.timeoutMs,
    });
  }

  throw new Error(`Unknown skill execution mode: ${skill.execution}`);
}

/**
 * Run a shell script with live log streaming. Unchanged from the task engine,
 * except that the log/checkpoint/process taps are the injected hooks.
 */
function executeScript(taskId, script, checkpoint, extraEnv, options = {}) {
  const log = options.log || noop;
  return new Promise((resolve, reject) => {
    // Pass checkpoint as env var so scripts can resume from where they left off
    const env = { ...process.env, ...homeEnv(homeDir()) };
    if (checkpoint) env.MEMDA_CHECKPOINT = checkpoint;
    if (extraEnv) Object.assign(env, extraEnv);
    env.MEMDA_BRAIN_OPEN = 'readonly'; // A task script child never migrates the live brain

    const child = spawn('bash', ['-c', script], {
      cwd: MEMDA_DIR,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    (options.onProcess || noop)(child);

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timeoutTimer = null;
    let killTimer = null;
    const timeoutMs = clampInt(options.timeoutMs, 0, 240000);
    const killGraceMs = clampInt(options.killGraceMs, DEFAULT_TASK_KILL_GRACE_MS, 10000);
    const clearTimers = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      timeoutTimer = null;
      killTimer = null;
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimers();
      (options.onClose || noop)(child);
      fn(value);
    };
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        log(`[timeout] Task exceeded ${timeoutMs}ms; stopping script process...`);
        try { child.kill('SIGTERM'); } catch { /* expected: the child may already have exited; ESRCH from a best-effort kill must not fail the run */ }
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* expected: the child may already have exited; ESRCH from a best-effort kill must not fail the run */ }
        }, killGraceMs);
        killTimer.unref?.();
      }, timeoutMs);
      timerUnref(timeoutTimer);
    }

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      text.split('\n').filter(Boolean).forEach(line => {
        log(line);
        // Lines starting with CHECKPOINT: are saved as resume points
        if (line.startsWith('CHECKPOINT:')) {
          (options.onCheckpoint || noop)(line.slice(11).trim());
        }
      });
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      text.split('\n').filter(Boolean).forEach(line => {
        log(`[stderr] ${line}`);
      });
    });

    child.on('close', (code) => {
      if (timedOut) {
        finish(reject, createTaskTimeoutError({ id: taskId, title: options.taskTitle || 'script task' }, timeoutMs));
        return;
      }
      if (code !== 0 && code !== null) {
        finish(reject, new Error(`Exit code ${code}: ${stderr.slice(0, 500)}`));
      } else {
        let output = stdout.trim();
        if (stderr.trim()) output += '\n[stderr] ' + stderr.trim();
        finish(resolve, output);
      }
    });

    child.on('error', (err) => {
      finish(reject, err);
    });
  });
}

function timerUnref(timer) {
  if (timer && typeof timer.unref === 'function') timer.unref();
}

module.exports = {
  executeSkill,
  executeScript,
  resolveScriptSkillTimeoutMs,
  createTaskTimeoutError,
  clampInt,
  DEFAULT_TASK_KILL_GRACE_MS,
  MAX_SKILL_DECLARED_TIMEOUT_MS,
};
