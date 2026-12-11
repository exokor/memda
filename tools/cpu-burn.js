#!/usr/bin/env node
'use strict';

// One busy-loop process for a `bash tools/deflake.sh
// <file> [n] --load` campaign. Its parent is tools/host-load.js, never deflake.sh itself: host-load.js
// owns the host-wide `host-load` broker token and starts these burners only once admitted. A burner
// burns a core until SIGTERM (default action), or until its parent goes away (checked once a
// second), so a killed host-load.js can never leave burners behind. Deliberately no child_process.
//
// A burner lowers its OWN OS priority through tools/background-priority.js
// `lowerOwnPriority()` -- nice 10, the SAME priority as the tests it loads. The hand-rolled
// recipe this replaces ran at nice 0 with no background-priority require.

const { lowerOwnPriority } = require('./background-priority');

const CHECK_INTERVAL_MS = 1000;
const SLICE_MS = 50;

// The burn loop, with every side effect injectable so it is unit-testable without spinning a core
// or renicing a real process (tests/cpu-burn-priority.test.js):
//   priority()      applied FIRST, before a single CPU slice is burned.
//   ppid()          the parent to watch; a value !== 1 that later CHANGES ends the burner.
//   exit(code)      process.exit by default; a test collects the code instead of leaving.
//   now()           Date.now by default, so the slice/parent-check arithmetic is drivable.
function runBurner({
  priority = lowerOwnPriority,
  ppid = () => process.ppid,
  exit = (code) => process.exit(code),
  now = Date.now,
  checkIntervalMs = CHECK_INTERVAL_MS,
  sliceMs = SLICE_MS,
} = {}) {
  // lower our own priority before any CPU is consumed.
  const applied = priority();
  const parent = ppid();
  // Already orphaned before this line ran (reparented to init): nothing owns us.
  if (parent === 1) {
    exit(0);
    return applied;
  }
  // SIGTERM: the default action ends us (a busy loop never yields to a JS handler).
  // Burn in short slices; once a second, check the parent is still ours.
  let lastCheck = now();
  for (;;) {
    const start = now();
    if (start - lastCheck >= checkIntervalMs) {
      lastCheck = start;
      if (ppid() !== parent) {
        exit(0);
        return applied;
      }
    }
    while (now() - start < sliceMs) { /* spin */ }
  }
}

if (require.main === module) runBurner();

module.exports = { runBurner, CHECK_INTERVAL_MS, SLICE_MS };
