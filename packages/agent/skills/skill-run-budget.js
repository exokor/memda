'use strict';
/**
 * Budgets for one runDueSkills tick: the count/time constants (moved out of skill-planner.js, which is
 * frozen at its line ceiling) and the per-run request budget.
 *
 * The scheduler runs the skills job inside ONE runtime-process request with a hard timeout
 * (workerTimeoutMs). When it expires the whole request is killed and the job is recorded as a
 * timeout. Every skill attempt must therefore finish, or be ended by its OWN timeout (the bundled
 * script runner kills its subprocess, the LLM executor throws), inside that outer budget.
 */

const runtimeExecutionContext = require('../lib/runtime-execution-context');

const DEFAULT_SKILL_RUN_BUDGET_MS = 45 * 1000;
const HARD_SKILL_RUN_BUDGET_MS = 10 * 60 * 1000;
const DEFAULT_SKILL_ATTEMPT_TIMEOUT_MS = 40 * 1000;
const HARD_SKILL_ATTEMPT_TIMEOUT_MS = 2 * 60 * 1000;
const DEFAULT_SKILL_MAX_EXECUTIONS_PER_RUN = 4;
const HARD_SKILL_MAX_EXECUTIONS_PER_RUN = 100;
const REQUEST_BUDGET_MARGIN_MS = 5000; // left for the post-attempt writes and the return
const REQUEST_BUDGET_FLOOR_MS = 10000; // below this, no new skill attempt starts this tick

function boundedPositiveInt(value, fallback, hardCap) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(Math.floor(n), hardCap));
}

// Absolute epoch ms at which the job's request is killed, or null when unbounded (local run).
// Order: an explicit opts.requestDeadlineAt / opts.requestBudgetMs (tests, in-process callers), then the
// request deadline the runtime worker publishes in its execution context (lib/runtime-process-pool.js
// sends record.deadlineAt = enqueuedAt + the job's workerTimeoutMs to the child).
function skillRequestDeadlineAt(opts = {}, startedAt = Date.now()) {
  const explicit = Number(opts.requestDeadlineAt);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const budget = Number(opts.requestBudgetMs);
  if (Number.isFinite(budget) && budget > 0) return startedAt + budget;
  const fromContext = Number(runtimeExecutionContext.current()?.deadlineAt);
  return Number.isFinite(fromContext) && fromContext > 0 ? fromContext : null;
}

// min(attemptMs, remaining request budget - margin); attemptMs null = "the room left"; no deadline = unclamped.
function clampToRequestBudget(attemptMs, { requestDeadlineAt = null, marginMs = REQUEST_BUDGET_MARGIN_MS, now = Date.now() } = {}) {
  if (requestDeadlineAt == null) return attemptMs;
  const room = Math.max(1, requestDeadlineAt - now - marginMs);
  return attemptMs == null ? room : Math.min(attemptMs, room);
}

// One tick's view of its request budget. margin/floor default to the constants above; tests inject short ones.
function createRequestBudget(opts = {}, startedAt = Date.now()) {
  const deadlineAt = skillRequestDeadlineAt(opts, startedAt);
  const nonNegative = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback);
  const marginMs = nonNegative(opts.requestBudgetMarginMs, REQUEST_BUDGET_MARGIN_MS);
  const floorMs = nonNegative(opts.requestBudgetFloorMs, REQUEST_BUDGET_FLOOR_MS);
  return {
    deadlineAt,
    floorMs,
    remainingMs: () => (deadlineAt == null ? Infinity : Math.max(0, deadlineAt - Date.now())),
    underFloor: () => deadlineAt != null && deadlineAt - Date.now() < floorMs,
    clamp: (attemptMs) => clampToRequestBudget(attemptMs, { requestDeadlineAt: deadlineAt, marginMs }),
    // The timeout for one script-skill attempt: min(declared, room). null = no request deadline (factory default applies).
    // `lookupDeclaredMs` reads the skill's declared timeout_ms; a missing loader entry just means "no declaration".
    scriptAttemptMs: (lookupDeclaredMs) => {
      if (deadlineAt == null) return null;
      let declared = null;
      try { declared = Number(lookupDeclaredMs()) || null; } catch { /* expected: DB-only skill with no loader entry; the room left applies */ }
      return Math.max(1, clampToRequestBudget(declared, { requestDeadlineAt: deadlineAt, marginMs }));
    },
  };
}

module.exports = {
  DEFAULT_SKILL_RUN_BUDGET_MS,
  HARD_SKILL_RUN_BUDGET_MS,
  DEFAULT_SKILL_ATTEMPT_TIMEOUT_MS,
  HARD_SKILL_ATTEMPT_TIMEOUT_MS,
  DEFAULT_SKILL_MAX_EXECUTIONS_PER_RUN,
  HARD_SKILL_MAX_EXECUTIONS_PER_RUN,
  boundedPositiveInt,
  skillRequestDeadlineAt,
  clampToRequestBudget,
  createRequestBudget,
};
