'use strict';

// Load-independent timing for tests. Wall-clock upper bounds on real
// work flake when the host is busy; CPU time spent by this process does not. Assert on cpuMs,
// a count, or mock timers -- never on Date.now()/performance.now() deltas.

function cpuMsSince(start) {
  const used = process.cpuUsage(start);
  return (used.user + used.system) / 1000;
}

// cpuMsOf(fn) -> { result, cpuMs }: user+system CPU of this process while the sync fn runs.
function cpuMsOf(fn) {
  const start = process.cpuUsage();
  const result = fn();
  return { result, cpuMs: cpuMsSince(start) };
}

// cpuMsOfAsync(fn) -> { result, cpuMs }: includes any other work this process does while awaiting.
async function cpuMsOfAsync(fn) {
  const start = process.cpuUsage();
  const result = await fn();
  return { result, cpuMs: cpuMsSince(start) };
}

module.exports = { cpuMsOf, cpuMsOfAsync };
