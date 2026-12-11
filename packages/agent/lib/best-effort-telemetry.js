'use strict';
// The ONE place the "telemetry / progress / runtime-event emission is
// best-effort" rationale lives. Observability side-channels (usage snapshots,
// progress callbacks, runtime-event ledger appends, shadow evaluations, metrics
// sinks) must never alter the control flow of the run they describe — but a
// failure to emit them is still a LOSS, so it is never swallowed silently:
//   - every failure increments a per-label counter (getBestEffortTelemetryFailures)
//   - the FIRST failure per label per process is warned via console.warn; later
//     failures of the same label only count, so a broken sink cannot flood logs.
// Callers: bestEffortTelemetry('coding.<what>', () => sink.emit(...)).
// Sync fn: returns fn()'s value, or undefined on throw. Async fn (returns a
// promise): returns a promise that resolves to the value, or to undefined on
// rejection — it NEVER rejects, so `await` at the call site cannot throw.

const failures = new Map();
const warned = new Set();

function report(label, error) {
  failures.set(label, (failures.get(label) || 0) + 1);
  if (warned.has(label)) return;
  warned.add(label);
  console.warn(`[telemetry] ${label} failed: ${error?.message || error}`);
}

function bestEffortTelemetry(label, fn) {
  let result;
  try {
    result = fn();
  } catch (error) {
    // REPORT: the sink threw synchronously — count it, warn once per label,
    // and return undefined so the observed run continues unchanged.
    report(label, error);
    return undefined;
  }
  if (result && typeof result.then === 'function') {
    return Promise.resolve(result).then(
      (value) => value,
      (error) => { report(label, error); return undefined; },
    );
  }
  return result;
}

function getBestEffortTelemetryFailures() {
  return Object.fromEntries(failures);
}

module.exports = { bestEffortTelemetry, getBestEffortTelemetryFailures };
