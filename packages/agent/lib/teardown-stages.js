'use strict';

// Staged, budget-bounded graceful teardown (agent.js's shutdown()
// sequence).
//
// Memda's overall force-exit deadline used to be a flat 5000ms — comfortably
// shorter than the sum of its real drain work (scheduler stop, channel/
// adapter close, telemetry flush, DB worker-pool drain, brain close), which
// can legitimately need ~19s. Every graceful shutdown therefore became a hard
// kill mid-drain: exactly the phantom/lock states the reliability work
// defends against.
//
// This module gives each drain stage its OWN sub-budget so a single hung
// stage can never eat the whole shutdown window: runShutdownStages() races
// each stage against its budget via Promise.race, logs a one-line warning and
// moves on when a stage times out (the stage's own promise keeps running in
// the background — arbitrary async work can't be cancelled — but nothing
// downstream waits on it), and always runs every later stage regardless of
// what happened to an earlier one.

const DEFAULT_DEADLINE_MS = 15000;
const MIN_DEADLINE_MS = 5000;
const MAX_DEADLINE_MS = 120000;

// Resolves MEMDA_SHUTDOWN_DEADLINE_MS from env, clamped to [5000, 120000].
// Mirrors the boundedNumber() pattern CTM's memda-supervisor.js already uses
// for its own env-derived timing knobs.
function resolveShutdownDeadlineMs(env = process.env) {
  const raw = Number(env.MEMDA_SHUTDOWN_DEADLINE_MS);
  const fallback = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_DEADLINE_MS;
  return Math.max(MIN_DEADLINE_MS, Math.min(MAX_DEADLINE_MS, fallback));
}

// Races a single stage's work against its budget. Never throws — a rejected
// stage is reported the same way a timed-out one is (logged, then the runner
// moves on) since a half-finished drain stage is not fatal to shutdown.
async function runStage(stage, { log }) {
  const { name, budgetMs, run } = stage;
  const startedAt = Date.now();
  const workPromise = Promise.resolve()
    .then(run)
    .then(
      (value) => ({ outcome: 'ok', value }),
      (error) => ({ outcome: 'error', error })
    );
  let timeoutTimer = null;
  const timeoutPromise = new Promise((resolve) => {
    timeoutTimer = setTimeout(() => resolve({ outcome: 'timeout' }), Math.max(0, budgetMs));
    if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();
  });

  const result = await Promise.race([workPromise, timeoutPromise]);
  clearTimeout(timeoutTimer);
  const elapsedMs = Date.now() - startedAt;

  if (result.outcome === 'timeout') {
    log(`[memda] shutdown stage ${name} timed out after ${budgetMs}ms — continuing`);
    // Swallow the late-settling work promise so a stage that timed out never
    // produces an unhandled rejection once it eventually finishes/throws.
    workPromise.catch(() => { /* expected: workPromise can never reject — its second .then() above (line 42-45) converts any run() rejection into a resolved {outcome:'error'} value, so this .catch exists only as a defensive guard against that invariant changing later */ });
  } else if (result.outcome === 'error') {
    log(`[memda] shutdown stage ${name} failed after ${elapsedMs}ms: ${result.error?.message || result.error} — continuing`);
  }

  return {
    name,
    timedOut: result.outcome === 'timeout',
    error: result.outcome === 'error' ? result.error : null,
    elapsedMs,
  };
}

// Runs every stage in order, in a single pass, never throwing. Each stage is
// { name, budgetMs, run: () => Promise|value }. Returns an array of per-stage
// outcomes for logging/telemetry/tests.
async function runShutdownStages(stages, { log = (msg) => console.error(msg) } = {}) {
  const results = [];
  for (const stage of stages || []) {
    // A malformed stage must not abort the rest of teardown.
    if (!stage || typeof stage.run !== 'function') continue;
    try {
      results.push(await runStage(stage, { log }));
    } catch (e) {
      const name = stage.name || '(unnamed)';
      log(`[memda] shutdown stage ${name} runner error: ${e?.message || e} — continuing`);
      results.push({ name, timedOut: false, error: e, elapsedMs: 0 });
    }
  }
  return results;
}

module.exports = {
  DEFAULT_DEADLINE_MS,
  MIN_DEADLINE_MS,
  MAX_DEADLINE_MS,
  resolveShutdownDeadlineMs,
  runShutdownStages,
};
