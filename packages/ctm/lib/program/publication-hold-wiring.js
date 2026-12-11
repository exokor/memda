'use strict';

// The
// WIRING of the periodic hold re-assert (`./hold-reseed.js`) into the progress-ledger tick, moved out of
// lib/program/watchdog-wiring.js — a file main keeps at its file-size cap, so the branch's additions had
// to live in a sibling module rather than inline. The step itself (async fs only, never throws, spawns no
// sync child) is `hold-reseed.js`'s whole; this module owns only the decisions the WIRING makes: whether
// a caller handed in its own step (a test's recording step), and that a present step is ticked.
//
// The DRIVER. The progress-ledger tick is NOT frequent enough to
// carry the hold's release refresh: its period is `CTM_PROGRAM_LEDGER_MS` (default 900 s, floored at
// 300 s), which is LONGER than the release lease (`RELEASE_LEASE_MS`, 600 s), so a forwarded release
// always expired before the next tick could refresh it. The production step therefore gets its OWN beat
// (`hold-reseed.js#startHoldReseedLoop`, `RELEASE_REFRESH_INTERVAL_MS` = 3 min), started here beside the
// step it drives. A caller's own injected step is returned untouched — no loop is started for it, so a
// test drives its own cadence and nothing leaks a timer.

const { createHoldReseedStep, startHoldReseedLoop } = require('./hold-reseed');

/**
 * The tick's hold-reseed step: the caller's own when it looks like a step (a test drives one over fakes),
 * else the production one built from this process's db/clock/env — with its own refresh loop started.
 * Built ONCE per tick factory, like the review step beside it — the step carries the per-program "last
 * re-assert" clock across ticks.
 *
 * @param {{holdReseedStep?:{tickOnce:Function}, holdReseedLoop?:object}} deps the tick's deps (an injected
 *   step wins; `holdReseedLoop` is `startHoldReseedLoop`'s test seam — timers/period/warn)
 * @param {{db:Function, now:Function, env:object}} ctx the surfaces `createHoldReseedStep` reads
 * @returns {{tickOnce:Function, stop?:Function}} the step to tick (with `stop` when it owns a loop)
 */
function buildHoldReseedStep(deps = {}, { db, now, env } = {}) {
  if (deps.holdReseedStep && typeof deps.holdReseedStep.tickOnce === 'function') return deps.holdReseedStep;
  const step = createHoldReseedStep({ db, now, env });
  // The OWN beat: the progress-ledger tick alone is too slow for the release lease (see the header).
  const stop = startHoldReseedLoop(step, deps.holdReseedLoop);
  return { tickOnce: step.tickOnce, stop };
}

/** Tick a present step; a step that was never built (null) is a no-op. */
async function runHoldReseedStep(step) {
  if (step) await step.tickOnce();
}

module.exports = { buildHoldReseedStep, runHoldReseedStep };
