'use strict';

// (shared-agent-memory, "honest boot-frozen memory capability versions"): the CTM half
// of the runtime capability report, plus the ONE normalization the fleet surfaces share.
//
// WHAT THIS IS
//   A tiny process-local record of the CTM memory code THIS PROCESS actually loaded (the API's
//   attempt schema + the broker's policy version), built once at server configure time from the
//   real module exports and never re-read. `GET /api/services/status`'s `ctm.memory` and
//   `GET /api/fleet/status`'s `memory_runtime.ctm` are its only readers.
//
// WHY FROZEN
//   Same reason `S._bootBuildSha` is: Node caches modules, so a running server keeps its old code
//   after the worktree moves. The versions below are recorded ONCE (at configure) and deep-frozen,
//   so a later configure — a dev reload, a test — can never rewrite the version a running process
//   reports, and a snapshot read performs no fs, subprocess or git read at all.
//
// NO PUBLIC SURFACE
//   `configure()` is internal wiring, not an API: no route and no operator action reaches it. It is
//   invoked once by lib/agent-memory-bootstrap.js's configureForServer(), immediately after the
//   real API/broker modules are configured.
//
// EXTENDED IT
//   The attempt envelope is schema 4 (`lib/api/agent-memory.js`'s ATTEMPT_SCHEMA_VERSION, read at
//   configure time); nothing here re-declares it. Nothing here probes for, requires or assumes a
//   module that does not exist — an unreported capability reads null (honest unknown), never an
//   invented version.

// The closed key sets and the normalizer/compare are shared with
// Memda (`packages/shared/agent-memory-compatibility.js`), which itself reads the required declaration from
// the pure shared contract. The two processes therefore cannot drift about WHICH capabilities exist,
// and this file keeps its own exports (tests and the fleet route read them here).
const {
  CTM_CAPABILITY_KEYS,
  MEMDA_CAPABILITY_KEYS,
  normalizeObservedReport,
  compareMemoryCompatibility,
} = require('@memda/shared/agent-memory-compatibility');

const SCHEMA = 1;

// CTM's own capability keys, in report order. A caller cannot widen the report by passing an extra
// name: an unknown key is dropped, never smuggled through.
const CAPABILITY_KEYS = CTM_CAPABILITY_KEYS;

let _snapshot = null;

/** A version is reported only when it is a positive safe integer; anything else is unknown (null). */
function _version(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function _deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) _deepFreeze(value[key]);
  return Object.freeze(value);
}

/** `Date.now() - uptime` — identity metadata for a report, never a timing threshold or a verdict. */
function defaultStartedAt(nowMs = Date.now(), uptimeSec = process.uptime()) {
  const startedAtMs = nowMs - (Number.isFinite(uptimeSec) ? Math.max(0, uptimeSec) * 1000 : 0);
  return new Date(startedAtMs).toISOString();
}

/** Pure: builds the report from the SUPPLIED values only. */
function buildMemoryReport({ boot_sha = null, pid = null, started_at = null, capabilities = null } = {}) {
  const source = capabilities && typeof capabilities === 'object' ? capabilities : {};
  const caps = {};
  for (const key of CAPABILITY_KEYS) caps[key] = _version(source[key]);
  return {
    schema: SCHEMA,
    pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    started_at: typeof started_at === 'string' && started_at ? started_at : null,
    boot_sha: typeof boot_sha === 'string' && boot_sha ? boot_sha : null,
    capabilities: caps,
  };
}

/**
 * Internal wiring (module-internal; there is no public configure API). The FIRST call freezes the
 * snapshot; every later call is a no-op that leaves it exactly as it was.
 */
function configure({ boot_sha = null, pid = null, started_at = null, capabilities = null } = {}) {
  if (_snapshot) return _snapshot;
  _snapshot = _deepFreeze(buildMemoryReport({
    boot_sha,
    pid: pid == null ? process.pid : pid,
    started_at: started_at == null ? defaultStartedAt() : started_at,
    capabilities,
  }));
  return _snapshot;
}

/** The frozen report, or null before the first configure(). Pure: no fs, no subprocess, no git. */
function snapshot() {
  return _snapshot;
}

/**
 * Pure: normalizes an OBSERVED Memda process's own report into the same contract, reading only
 * fields Memda explicitly reported. Two things are deliberately NOT done here:
 *   * no capability is inferred from disk, from a HEAD sha, or from a successful `tools/list` —
 *     an unreadable/unreported capability stays null ("unknown");
 *   * no compatible/current/incompatible verdict is invented here. Such a verdict could only
 *     ever be normalized from explicitly reported version fields; until one needs it, the report
 *     carries evidence and nothing else.
 * A report whose `pid` is not a safe positive integer is not evidence at all.
 */
function normalizeMemdaMemory(report) {
  // The SAME normalizer the shared comparator uses, so a report this reader accepts is exactly
  // a report the comparison can score — an absent/malformed/future container schema or a
  // missing/non-positive pid is null ("unknown"), never a guess.
  return normalizeObservedReport(report, 'memda');
}

/**
 * The observed Memda report, or null. `null` is the honest answer for every case that is not
 * positive evidence that the RUNNING child produced this report:
 *   * the daemon is not running (a stopped process has no current capabilities);
 *   * the status carries no safe positive pid, so a report cannot be attributed to a process;
 *   * no `/healthz` `code.memory` report has been observed yet (an old Memda build, or before the
 *     supervisor's first ledger tick);
 *   * the report's own `pid` differs from the running child's — a report from a PREVIOUS child must
 *     never masquerade as current evidence for the new one.
 */
function observedMemdaMemory(memdaStatus) {
  if (!memdaStatus || memdaStatus.running !== true) return null;
  const pid = memdaStatus.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return memoryForPid(memdaStatus.mcpMonitor && memdaStatus.mcpMonitor.code, pid);
}

/**
 * The same attribution rule, stated once, for a caller that holds a raw observed `/healthz` `code`
 * object rather than a whole status: the report is evidence only when its own `pid` is the pid it is
 * being attributed to. Anything else — no code block, no `code.memory` (an older Memda build), an
 * unsafe pid, or a report from a different pid — is null, never a guess and never a disk read.
 */
function memoryForPid(code, pid) {
  if (!code || typeof code !== 'object') return null;
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const report = code.memory;
  if (!report || typeof report !== 'object' || report.pid !== pid) return null;
  return normalizeMemdaMemory(report);
}

// `currentPid` is the daemon this snapshot is ABOUT (getStatusSnapshot/statusWithDiagnostics
// pass it). The code report below needs an EXACT current positive pid AND the current supervised
// generation — a previous daemon's report is dropped (null), even when a respawn reused its pid.
function codeForPid(code, identity, currentPid, currentGeneration) {
  return identity && Number.isSafeInteger(currentPid) && currentPid > 0 && identity.pid === currentPid && identity.generation === currentGeneration ? code : null;
}

// The daemon's OWN report — memoryForPid() is null for an absent/mismatched one.
// The row's `pid` is the pid THIS tick observed (an adopted daemon's, not childPid), and
// a stale-generation tick (guarded above) never journals its report as the new daemon's.
function withGatewayMemory(fields, code, pid) {
  return { ...fields, code_memory: memoryForPid(code, pid) };
}

/**
 * The fleet status route's `memory_runtime`: CTM's own frozen snapshot plus what the RUNNING Memda
 * child reported about itself. Pure — it reads the already-cached supervisor snapshot it is handed
 * and never polls, probes or triggers a refresh, so a status read stays a status read.
 */
function fleetSnapshot(memdaStatus) {
  const ctm = snapshot();
  const memda = observedMemdaMemory(memdaStatus);
  // The required-versus-observed verdict, APPENDED so the existing `ctm`
  // and `memda` evidence objects are untouched. Pure and diagnostic: it reads the two reports it was
  // just handed, and a missing/stale report is `unknown`, never `active` and never a readiness
  // failure or a restart trigger.
  return { ctm, memda, compatibility: compareMemoryCompatibility({ ctm, memda }) };
}

module.exports = {
  SCHEMA,
  CAPABILITY_KEYS,
  MEMDA_CAPABILITY_KEYS,
  buildMemoryReport,
  configure,
  snapshot,
  memoryForPid,
  codeForPid,
  withGatewayMemory,
  normalizeMemdaMemory,
  observedMemdaMemory,
  fleetSnapshot,
  defaultStartedAt,
};
