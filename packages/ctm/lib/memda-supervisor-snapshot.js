'use strict';

// The supervisor's cache of the last-known /healthz-reported readings, and the
// mcpMonitorSnapshot fields those readings contribute.
//
// Extracted verbatim from lib/memda-supervisor.js
// so the opportunistic-tick bookkeeping lives in one place: the state is filled
// only by applyLedgerStatus(), on the monitor's own scheduled tick (never on a
// read-only status poll — see trackCounters in runMcpReadinessCheck()), and read
// back out by healthzSnapshotFields() for the UI/incident log. Pure aside from
// mutating the readings object it is handed.

const { codeForPid } = require('./agent-memory-runtime');

// The readings cache. Every field starts null, meaning "not yet observed this
// boot" — never conflate that with a healthy/absent reading.
function createHealthzReadings() {
  return {
    // Last-known foreground-contract ledger
    // fail-open reason reported by memda's /healthz (see checkForegroundLedger()
    // in memda-supervisor.js), or null when healthy/unknown.
    ledgerError: null,
    // Last-known wal_bytes/jobs_stale golden-four readings from memda's
    // /healthz, refreshed on the same opportunistic tick as the ledger check
    // above (see defaultCheckForegroundLedger()) — reusing that existing poll
    // instead of adding a second outbound request for this data.
    wal: null,
    jobsStale: null,
    eventLoopP99Ms: null,
    governor: null,
    walAt: null,
    jobsStaleAt: null,
    governorAt: null,
    // Same opportunistic /healthz tick as the golden-four
    // fields above — memda's own code.{bootSha,headSha,stale} and
    // schema.{version,targetVersion,ahead}, for the header restart banner.
    code: null,
    // The pid+GENERATION the code report above was OBSERVED from. A respawn replaces the daemon
    // (and may even reuse its pid), and the previous one's report must not be served as the new one's.
    codeIdentity: null,
    schema: null,
    // Memda's readiness.brain_query block, same opportunistic tick.
    brainQuery: null,
  };
}

// Merge one /healthz foreground-ledger response into `readings`. Only fields
// actually present in this response overwrite a cached value — an older
// injected/faked checkForegroundLedger (tests, or an older memda build)
// that returns `{ok, ledgerError}` alone must not blank out a previously
// cached reading. `nowFn` is the supervisor's injectable clock, called lazily
// only for the fields this response actually carries. Returns true when the
// response was ok and merged.
function applyLedgerStatus(readings, ledgerStatus, { nowFn, pid = null, generation = null } = {}) {
  if (!ledgerStatus || !ledgerStatus.ok) return false;
  readings.ledgerError = ledgerStatus.ledgerError || null;
  if ('wal' in ledgerStatus) {
    readings.wal = ledgerStatus.wal || null;
    readings.walAt = nowFn();
  }
  if ('jobsStale' in ledgerStatus) {
    readings.jobsStale = ledgerStatus.jobsStale || null;
    readings.jobsStaleAt = nowFn();
  }
  if ('governor' in ledgerStatus) {
    readings.governor = ledgerStatus.governor || null;
    readings.governorAt = nowFn();
  }
  if ('memdaEventLoopP99Ms' in ledgerStatus) readings.eventLoopP99Ms = ledgerStatus.memdaEventLoopP99Ms;
  if ('code' in ledgerStatus) { readings.code = ledgerStatus.code || null; readings.codeIdentity = { pid: pid || null, generation }; }
  if ('schema' in ledgerStatus) readings.schema = ledgerStatus.schema || null;
  if ('brainQuery' in ledgerStatus) readings.brainQuery = ledgerStatus.brainQuery || null;
  return true;
}

// The mcpMonitorSnapshot() fields these readings contribute, in the same key
// order the supervisor has always emitted them. `currentPid` is the daemon this
// snapshot is ABOUT (codeForPid drops a report whose pid/generation is not
// exactly the one being supervised).
function healthzSnapshotFields(readings, { nowFn, currentPid = null, mcpGeneration } = {}) {
  return {
    // Memda's /healthz-reported foreground-contract ledger
    // fail-open marker — null when healthy, unset, or not yet checked.
    foreground_ledger_error: readings.ledgerError,
    // Golden-four wal_bytes/jobs_stale, opportunistically cached off the
    // same /healthz tick as the line above — null until the first tick (or if
    // memda hasn't run its wal-checkpoint job yet this boot).
    wal: readings.wal,
    wal_age_ms: readings.walAt == null ? null : Math.max(0, nowFn() - readings.walAt),
    jobs_stale: readings.jobsStale,
    jobs_stale_age_ms: readings.jobsStaleAt == null ? null : Math.max(0, nowFn() - readings.jobsStaleAt),
    governor: readings.governor,
    governor_age_ms: readings.governorAt == null ? null : Math.max(0, nowFn() - readings.governorAt),
    memda_event_loop_p99_ms: readings.eventLoopP99Ms,
    // Last-known code-version/schema readings, same tick as above. `code.memory` is the
    // RUNNING daemon's own capability report, carried through this one passthrough (see above).
    code: codeForPid(readings.code, readings.codeIdentity, currentPid, mcpGeneration),
    schema: readings.schema,
    brain_query: readings.brainQuery,
  };
}

module.exports = { createHealthzReadings, applyLedgerStatus, healthzSnapshotFields };
