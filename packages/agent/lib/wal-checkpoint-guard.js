'use strict';
// WAL size measurement + PASSIVE→TRUNCATE escalation decision logic for the
// 'wal-checkpoint' scheduler job (agent.js). Pulled into its own module so the decision
// math (threshold comparison, consecutive-over-threshold streak, escalation gate) can be
// unit-tested against a hermetic tmp DB without spinning up the full scheduler + brain
// owner-worker IPC round trip that agent.js wires this into at runtime.
//
// "Quiet" signal: no system-wide idle/quiet signal exists yet (scheduler jobs don't expose
// one), so the documented fallback applies — 2 consecutive over-threshold PASSIVE runs count
// as "quiet enough" to justify a TRUNCATE attempt. The owner worker's own
// authorizeCheckpoint() (./sqlite-checkpoint-policy.js) independently re-verifies its write
// queue is empty before actually running TRUNCATE; this module's streak is only the
// scheduler's half of that gate.

const fs = require('fs');

const DEFAULT_WAL_ALARM_BYTES = 268435456; // 256 MB
// Floor is deliberately small (not MB-scale) so tests can exercise the alarm/escalation
// path against a hermetic tmp DB without writing hundreds of MB of fixture data — it only
// exists so a bad env value (0/negative) can't silently disable the alarm outright.
const MIN_WAL_ALARM_BYTES = 4096;
const MAX_WAL_ALARM_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB ceiling

// Default 256MB; env-overridable via MEMDA_WAL_ALARM_BYTES, clamped to [1MB, 10GB].
function walAlarmBytesFromEnv(env = process.env) {
  const raw = Number(env?.MEMDA_WAL_ALARM_BYTES);
  const parsed = Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : DEFAULT_WAL_ALARM_BYTES;
  return Math.max(MIN_WAL_ALARM_BYTES, Math.min(MAX_WAL_ALARM_BYTES, parsed));
}

// Stats <dbPath>-wal. Returns 0 (not an error) when the file is missing — a fully
// checkpointed DB, or one not currently in WAL mode, has no -wal file.
function measureWalBytes(dbPath, fsImpl = fs) {
  try {
    return fsImpl.statSync(`${dbPath}-wal`).size;
  } catch {
    return 0;
  }
}

// Pure decision step for one wal-checkpoint job run. `streak` is the number of
// consecutive prior runs (including none) that were already over threshold; escalation
// triggers once this run makes it 2 in a row.
function evaluateWalGuard({ walBytes, alarmBytes, streak = 0 } = {}) {
  const bytes = Number(walBytes) || 0;
  const threshold = Number(alarmBytes) || DEFAULT_WAL_ALARM_BYTES;
  const overThreshold = bytes > threshold;
  if (!overThreshold) return { overThreshold: false, nextStreak: 0, shouldEscalate: false };
  const nextStreak = Math.max(0, Math.trunc(Number(streak) || 0)) + 1;
  return { overThreshold: true, nextStreak, shouldEscalate: nextStreak >= 2 };
}

// Last-measurement cache. The wal-checkpoint scheduler job (agent.js)
// already measures the -wal file every run (see evaluateWalGuard() above);
// this just remembers the last result in-memory so /healthz can surface it
// for CTM's golden-four signal without a second fs.statSync — the guardrail
// this module was warned against is "do NOT stat the file from CTM's main
// thread", and the cheapest way to honor that is to never ask CTM to reach
// across processes for it at all: the daemon that already measured it caches
// the number, and /healthz (already an in-memory-only read) just echoes it.
let _lastMeasurement = null;

function setLastMeasurement({ walBytes, alarmBytes, overThreshold, measuredAtMs } = {}) {
  _lastMeasurement = {
    bytes: Number(walBytes) || 0,
    alarmBytes: Number(alarmBytes) || DEFAULT_WAL_ALARM_BYTES,
    overThreshold: !!overThreshold,
    measuredAtMs: Number.isFinite(Number(measuredAtMs)) ? Number(measuredAtMs) : Date.now(),
  };
  return _lastMeasurement;
}

function getLastMeasurement() {
  return _lastMeasurement ? { ..._lastMeasurement } : null;
}

function _resetLastMeasurementForTests() {
  _lastMeasurement = null;
}

module.exports = {
  DEFAULT_WAL_ALARM_BYTES,
  MIN_WAL_ALARM_BYTES,
  MAX_WAL_ALARM_BYTES,
  walAlarmBytesFromEnv,
  measureWalBytes,
  evaluateWalGuard,
  setLastMeasurement,
  getLastMeasurement,
  _resetLastMeasurementForTests,
};
