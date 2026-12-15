'use strict';

const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { createErrorSink } = require('./error-sink');
const { resolveRealNode } = require('./real-node');
const { processTitle: formatProcessTitle, processTitleCandidates } = require('./process-title');
const { appendLifecycleLine } = require('./lifecycle-journal');
const { shouldLogGatewayReady, gatewayReadyFields } = require('./memda-gateway-ready');
const { probeForegroundLedger } = require('./memda-foreground-ledger-probe');
const { withGatewayMemory } = require('./agent-memory-runtime'); // code identity/memory evidence (pure)
// (T3, D10b): the SAME pure normalizer the fleet comparison uses, so the readiness
// probe carries the child's loaded-capability report in exactly one shape (`memory`).
const { normalizeObservedReport } = require('@memda/shared/agent-memory-compatibility');
const { createHealthzReadings, applyLedgerStatus, healthzSnapshotFields } = require('./memda-supervisor-snapshot'); // moved out for the file-size ratchet
const { computeMemdaBuildHash, resolveBootAdoption } = require('./memda-build-identity');
const { readOnDiskPairProtocol } = require('@memda/shared/ctm-memda-pair-protocol');
const { rotateBoundedLog } = require('./memda-log-rotation'); // moved out for the file-size ratchet; still exported below
// the three ps-output parsers moved out verbatim for the file-size ratchet.
const { resolveDuplicateInstanceExit, parsePsOutput, parsePsElapsedSeconds, parsePsWithPpid } = require('./memda-duplicate-instance');
const { defaultArtifactAuthorityRegistry } = require('./memda-artifact-authority-registry');
// share the exact CTM primary-vs-dev/test predicate with
// lib/ctm-boot-lifecycle.js (same package, no cross-repo require boundary)
// instead of re-deriving a second, potentially-diverging copy.
const { isPrimaryInstance: isPrimaryCtmInstance } = require('./ctm-boot-lifecycle');
// a same-title ps row is never enough on its own — see
// lib/memda-kill-authority.js for why (untagged non-primary instances share
// the primary's exact "Memda" title).
const { orphanParentPids } = require('@memda/shared/orphan-parents');
const { killTree, requestShutdown, supportsGracefulSignal, treeStopTargets } = require('@memda/shared/platform/process-tree.js'); // treeStopTargets
const { listProcesses, listeningPids } = require('@memda/shared/platform/proc-info.js');
const { isOwnedRow, indexRowsByPid, logSkippedForeignPids } = require('./memda-kill-authority');
const { createPidFacts } = require('./memda-supervisor-pid-facts'); // per-pid start time + ownership proof, read once
const {
  checkMemdaNativeDeps,
  rebuildMemdaNativeDeps,
  shouldRebuildNativeDeps,
} = require('./memda-native-health');
const { BOOT_NATIVE_CHECK_RETRY_DELAYS_MS, retryNativeCheckTimeouts } = require('./memda-native-boot-retry');
// classify a dead child as a plain crash vs "dependencies
// incomplete" and, for the latter, run a one-shot marker-guarded npm-install
// repair. See lib/memda-deps-repair.js for the full contract.
const {
  classifyChildFailure,
  attemptDepsRepair,
  readBootFailure,
  readCrashLogTail,
} = require('./memda-deps-repair');
// Best-effort manifestHash fallback (when no fresh boot-failure.json exists
// to read one from — e.g. a plain exit-76 with no boot-preflight report, or
// a crash-log-only 'Cannot find module' match) — see maybeHandleDepsFailure()
// below. Absent in shipped layouts that don't carry tools/deps-doctor.js
// alongside packages/agent/; degrades to the 'unknown' hash bucket, never throws.
let depsDoctorCheckDeps = null;
try {
  ({ checkDeps: depsDoctorCheckDeps } = require(require('@memda/shared/repo-root').binScript('deps-doctor.js', __dirname)));
} catch { /* expected: shipped layouts may not carry tools/deps-doctor.js; depsDoctorCheckDeps stays null */ }

// backoff-forever restart policy. Replaces the old "5 restarts in 300s
// -> intentionallyStopped=true forever" latch (see git history) with capped,
// jittered, EXPONENTIAL backoff that retries FOREVER — never a dead end with
// no timer pending. See computeBackoffDelayMs() for the exact formula and
// RESTART_BACKOFF_INCIDENT_THRESHOLD_MS for when it becomes incident-worthy.
const EXEMPT_EXIT_CODES = new Set([
  75, // storage migration (agent.js) — deliberate self-restart, not a crash.
  9,  // self-detected wedge — deliberate self-restart, not a crash.
]);
// Below this backoff delay, a restart is just the supervisor doing its job
// (an early, isolated crash isn't actionable). At/above it we surface
// `memda_restart_backoff` so memda-repair.js can raise a user-visible
// incident ("Memda is crash-looping, retrying every Xs") instead of staying
// silent the way the old rate-limited MCP-recovery branch did.
const RESTART_BACKOFF_INCIDENT_THRESHOLD_MS = 60000;
// Recovery kills (heartbeat/liveness driven) get their own budget, separate
// from the crash-exit backoff streak: up to RECOVERY_BURST_MAX inside
// RECOVERY_BURST_WINDOW_MS get an immediate kill+respawn; beyond that we no
// longer trust "kill+respawn right now" (the daemon keeps coming back wedged
// every ~60-90s) and fold the situation into the same exponential backoff
// ordinary crashes use instead of dropping/disarming (see
// recoverFromMcpReadinessFailure()).
// golden-four "restarts_last_hour" signal, computed off every actual
// respawn (see spawnMemda()'s choke point) excluding the initial boot spawn.
const RECOVERY_BURST_MAX = 3;
const RECOVERY_BURST_WINDOW_MS = 30 * 60 * 1000;
// restart counting/storm-dedup, extracted (file-size lint).
const { createRestartAccounting } = require('./memda-restart-accounting');
// exit classification (crash vs external_signal vs exempt vs spawn_failed) + the
// externalStops 30-minute ring, extracted (file-size lint) — see that
// module's header for the classification rules.
const { classifyExit, createExternalStopsRing } = require('./memda-exit-classifier');
// daemon-side one-shot breadcrumb naming which signal is
// driving a given shutdown — see packages/agent/lib/shutdown-reason.js's header.
// Guarded: a standalone CTM install has no memda sibling; without the reader
// every exit simply classifies by code/signal alone (readShutdownReason -> null).
let readShutdownReason = () => null;
try { ({ readShutdownReason } = require('@memda/agent/lib/shutdown-reason')); } catch { /* expected: no memda sibling checkout (standalone CTM); reason-file classification degrades to null */ }
const DIAGNOSTICS_FLAG_NAMES = [
  'MEMDA_RUNTIME_DIAGNOSTICS',
  'MEMDA_DIAGNOSTICS',
];

function writeJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

// The supervisor's one process-launch site: resolves {err, stdout}, never rejects.
function execFileCapture(file, args, options) {
  return new Promise((resolve) => {
    execFile(file, args, options, (err, stdout) => resolve({ err, stdout: String(stdout || '') }));
  });
}

const execFileText = (file, args) => execFileCapture(file, args, { timeout: 2000, maxBuffer: 1024 * 1024 })
  .then(({ err, stdout }) => (err ? '' : stdout));

// win32 has neither lsof nor ps, so the platform seam answers both reads there
// (listeningPids + listProcesses). POSIX keeps today's exact lsof/ps commands and parse.
async function findListeningPidsByExactCommand(port, commandName, { platform = process.platform, run } = {}) {
  const win = platform === 'win32';
  const pids = win
    ? await listeningPids(port, { platform, run })
    : [...new Set(String(await execFileText('lsof', [`-tiTCP:${port}`, '-sTCP:LISTEN', '-nP'])).split(/\s+/).map(Number).filter(Number.isInteger))];
  if (pids.length === 0) return [];
  const rows = win
    ? await listProcesses({ platform, run })
    : parsePsOutput(await execFileText('ps', ['-p', pids.join(','), '-o', 'pid=,command=']));
  return rows.filter(row => row.command === commandName).map(row => row.pid);
}

async function getProcessUptime(pid) {
  const stdout = await execFileText('ps', ['-p', String(pid), '-o', 'etime=']);
  return parsePsElapsedSeconds(stdout);
}

// A full `ps -axo ... command=` table on a busy host (each claude CLI carries a large inline
// --mcp-config) can exceed the default execFileText cap, which then truncated it and made the
// error read as an EMPTY table: getStatus/killAll/reap all saw "no Memda" while a restart's
// survivor still held the port. A failed or empty snapshot is null.
const PS_SNAPSHOT_MAX_BUFFER = 64 * 1024 * 1024;
const PS_SNAPSHOT_TIMEOUT_MS = 5000;

function psSnapshotRows(err, stdout) {
  if (err) return null;
  const rows = parsePsWithPpid(stdout);
  return rows.length > 0 ? rows : null; // a real `ps -ax` always lists launchd and ps itself
}

async function listPidsWithPpid() {
  const opts = { timeout: PS_SNAPSHOT_TIMEOUT_MS, maxBuffer: PS_SNAPSHOT_MAX_BUFFER };
  const { err, stdout } = await execFileCapture('ps', ['-axo', 'pid=,ppid=,command='], opts);
  const rows = psSnapshotRows(err, stdout);
  if (!rows) console.warn(`[memda] ps snapshot failed: ${(err && (err.code || err.signal)) || 'empty'} (${Buffer.byteLength(stdout)} bytes)`);
  return rows;
}

// proving that ONE pid is ours
// needs only that pid's row. The whole `ps -axo` table is large and slow on a busy host; a
// `ps -p <pid>` read is a single process. Rows are parsed by the SAME parser the whole-table read
// uses, so ownership (isOwnedRow) sees an identical row shape.
//   rows  -> ps ran; [] means the pid has no row (not ours, or already gone)
//   null  -> the probe itself failed; callers must treat that as "not proven owned", never as [].
async function listPidRow(pid) {
  const { err, stdout } = await execFileCapture('ps', ['-p', String(pid), '-o', 'pid=,ppid=,command='], {
    timeout: PS_SNAPSHOT_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
  });
  if (err) return null;
  return parsePsWithPpid(stdout);
}

// orphan reap path signature — a small, pure, directly-testable
// predicate deliberately kept separate from the exact-title match. A bare
// `command.includes(rootMarker)` has two failure modes: (1) no path-boundary
// check, so a sibling install whose path has this instance's root as a
// string PREFIX (`/x/memda` vs `/x/memda-canary`, `memda-main` vs
// `memda-mainX`) would match and get killed; (2) it fires for ANY process
// whose command line merely MENTIONS the path (`tail -f .../memda/logs/x`,
// an editor with the file open) instead of only memda's own script
// invocations. Require a whitespace-delimited token that (a) starts with the
// root followed by an actual path separator (closes the prefix-collision
// hole) AND (b) ends in `.js` (closes the "just mentions the path" hole —
// only a script-shaped argument counts, e.g. `.../memda/workers/x.js` or
// `.../memda/agent.js`, never a log path or an arbitrary argument). Parse
// conservatively: when in doubt, don't match — never kill by name alone.
function commandInvokesScriptUnderRoot(command, rootMarker) {
  if (!command || !rootMarker) return false;
  const prefix = rootMarker.endsWith(path.sep) ? rootMarker : rootMarker + path.sep;
  const tokens = String(command).split(/\s+/).filter(Boolean);
  return tokens.some((token) => token.startsWith(prefix) && token.endsWith('.js'));
}

const defaultProcessOps = {
  pid: process.pid,
  orphanParentPids,
  kill: (pid, signal) => process.kill(pid, signal),
  // the win32 tree stop + the "please stop" request; optional members of an injected processOps (killTreeSeam falls back to `kill`).
  killTree: (pid, options) => killTree(pid, options), requestShutdown: (child, options) => requestShutdown(child, options), treeStopTargets: (roots, options) => treeStopTargets(roots, options),
  findListeningPidsByExactCommand,
  getProcessUptime,
  listPidsWithPpid,
  listPidRow,
};

function isSourceCheckout(rootDir) {
  try {
    const gitPath = path.join(rootDir, '.git');
    if (fs.existsSync(gitPath)) return true;
  } catch { /* expected: best-effort .git probe for dev-vs-primary detection; any read failure falls through to the safe non-git default below */ }
  return false;
}

function hasExplicitDiagnosticsFlag(env) {
  return DIAGNOSTICS_FLAG_NAMES.some((name) => Object.prototype.hasOwnProperty.call(env, name));
}

function boundedNumber(value, fallback, min, max) {
  const number = Number(value);
  const resolved = Number.isFinite(number) ? number : fallback;
  return Math.max(min, Math.min(max, resolved));
}

// The ONE derivation of the crash-log path; `realHomeSafe` comes from the per-instance isRealHomeSafe() closure. MEMDA_CRASH_LOG_PATH (set + non-empty) wins over both computed forms but never over an explicit crashLogPath; `env` is injectable so the resolver stays testable.
function resolveCrashLogPath({ crashLogPath, realHomeSafe, instanceTag, memdaPort, configDir, env = process.env }) {
  return crashLogPath || env.MEMDA_CRASH_LOG_PATH || (
    realHomeSafe
      ? path.join(os.homedir(), '.memda', 'logs', `crash-${instanceTag || String(memdaPort)}.log`)
      : path.join(configDir, 'memda-crash.log')
  );
}

function readPidFile(pidFile) { // Moved verbatim out of createMemdaSupervisor() for the file-size ratchet: the path producer it closed over (and writePidFile's configDir) is now an explicit parameter; sleep() below closed over nothing.
  try {
    const pid = parseInt(fs.readFileSync(pidFile(), 'utf8').trim(), 10);
    return pid || null;
  } catch {
    return null;
  }
}

function writePidFile(pid, pidFile, configDir) {
  try {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(pidFile(), String(pid));
    return true;
  } catch {
    return false;
  }
}

function removePidFile(pidFile) {
  try {
    fs.unlinkSync(pidFile());
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createMemdaSupervisor({
  ctmDir,
  configDir,
  ctmPort = process.env.CTM_PORT || 3456,
  memdaPort,
  instanceTag,
  memdaToken = null,
  telemetry = { track() {} },
  isDisabled = () => !!process.env.MEMDA_DISABLED,
  // boot-time orphan reap. Env default is ON in code (only an explicit
  // '0' disables it) — mirrors isDisabled's injection style so tests can
  // override the predicate directly instead of mutating process.env.
  orphanReapEnabled = () => process.env.MEMDA_ORPHAN_REAP !== '0',
  orphanReapGraceMs: orphanReapGraceMsInput = Number(process.env.MEMDA_ORPHAN_REAP_GRACE_MS || 3000),
  processOps = defaultProcessOps,
  nativeDeps = { check: checkMemdaNativeDeps, rebuild: rebuildMemdaNativeDeps, shouldRebuild: shouldRebuildNativeDeps },
  spawnProcess = spawn,
  nativeCheckIntervalMs = 60000,
  // native Windows needs longer from spawn to bind its port (~20s module load + ~20s agent boot), so a POSIX-sized 30s deadline false-failed Windows boots. Platform-aware, sized with headroom over the worst case.
  mcpReadyTimeoutMs = (processOps.platform || process.platform) === 'win32' ? 90000 : 30000,
  mcpReadyRetryMs = 250,
  mcpReadyProbe = null,
  requestMcpJson: requestMcpJsonOverride = null,
  // (#6, Wave-0 carry-note): injectable seam for the /healthz
  // foreground-ledger check (see checkForegroundLedger() below), mirroring
  // mcpReadyProbe/readHeartbeat — tests never need a real memda HTTP server.
  // Returns { ok, ledgerError } where ledgerError is a string reason or null.
  checkForegroundLedger = null,
  // seam for the on-disk Memda tree hash bootStart() compares with the adopted daemon's /healthz code.buildHash.
  computeLocalBuildHash = null,
  bootAdoptionSleep = null, // test seam for the 2 s null-buildHash re-probe
  bootNativeRetryDelaysMs = BOOT_NATIVE_CHECK_RETRY_DELAYS_MS, bootNativeRetrySleep = null, // timed-out preflight retries
  // the CTM↔Memda
  // pair protocol this CTM booted with (server/init/01.js captures it; 0 = unknown/unreadable). Only
  // a KNOWN positive value is compared — an unknown one is not a skew, exactly as the refusal in
  // lib/api/worktrees.js fails open. A respawn is NEVER refused on skew either way: it
  // journals one `pair_protocol_skew` line and reports the field in every status answer, because a
  // refused respawn would turn a version mismatch into a full Memda outage.
  bootPairProtocol = 0,
  // Injectable seam (mirrors readHeartbeat/mcpReadyProbe above): production reads the on-disk
  // protocol fresh at spawn time; a test places a version ahead of the boot value without editing
  // the checked-in JSON.
  readPairProtocol = readOnDiskPairProtocol,
  // How often getStatus() may re-probe a running Memda whose last verdict is
  // not-ready, to self-heal a stale startup timeout (a too-short probe vs a slow
  // brain boot). Throttled so frequent status polls don't hammer the MCP endpoint.
  mcpReadySelfHealIntervalMs = 3000,
  mcpMonitorIntervalMs: monitorIntervalInput = Number(process.env.MEMDA_MCP_MONITOR_INTERVAL_MS || 5000),
  // 8000ms > the 5000ms MCP tool budget the probe exercises (memda_memory_status
  // goes through admission control + a size-1 foreground lane) — the old 2000ms
  // default guaranteed a false-failing probe under any real tool-budget pressure.
  mcpMonitorProbeTimeoutMs: monitorProbeTimeoutInput = Number(process.env.MEMDA_MCP_MONITOR_PROBE_TIMEOUT_MS || 8000),
  mcpMonitorFailureThreshold: monitorFailureThresholdInput = Number(process.env.MEMDA_MCP_MONITOR_FAILURE_THRESHOLD || 3),
  mcpMonitorRestartCooldownMs: monitorRestartCooldownInput = Number(process.env.MEMDA_MCP_MONITOR_RESTART_COOLDOWN_MS || 60000),
  mcpMonitorStartupGraceMs: monitorStartupGraceInput = Number(process.env.MEMDA_MCP_MONITOR_STARTUP_GRACE_MS || mcpReadyTimeoutMs),
  // the ONLY signal allowed to trigger a liveness kill+respawn. MCP
  // probe failures alone never do (see runMcpReadinessCheck) — a daemon that
  // is up but busy (e.g. initialIngest right after boot) fails MCP tool-call
  // probes without being dead. Heartbeat staleness catches an actually wedged
  // event loop instead of a busy-but-healthy one.
  livenessStaleMs: livenessStaleMsInput = Number(process.env.MEMDA_LIVENESS_STALE_MS || 90000),
  // backoff-forever restart policy knobs (see computeBackoffDelayMs()).
  restartBackoffBaseMs: restartBackoffBaseMsInput = Number(process.env.MEMDA_RESTART_BACKOFF_BASE_MS || 5000),
  restartBackoffCapMs: restartBackoffCapMsInput = Number(process.env.MEMDA_RESTART_BACKOFF_CAP_MS || 300000),
  restartStreakResetMs: restartStreakResetMsInput = Number(process.env.MEMDA_RESTART_STREAK_RESET_MS || 600000),
  // how long stopForProcessExit() waits for the SIGTERM'd child to
  // actually exit before escalating to SIGKILL — deliberately >= memda's own
  // MEMDA_SHUTDOWN_DEADLINE_MS (default 15000, see packages/agent/lib/teardown-stages.js)
  // so a memda that is legitimately draining within its own deadline gets to
  // finish instead of being SIGKILLed mid-write by CTM's process-exit path
  // (see server.js's shutdown()) — pre-P1 orphans came from exactly this
  // race. Healthy-child paths (stopForProcessExit, apiStop, apiRestart,
  // restartQuiet) all use this long wait; only bootStart's pre-spawn cleanup
  // and recoverFromMcpReadinessFailure (presumed-wedged process) keep
  // killAll()'s short 2000ms default.
  childExitWaitMs: childExitWaitMsInput = Number(process.env.MEMDA_CHILD_EXIT_WAIT_MS || 16000),
  // Injectable RNG seam for tests (full-jitter backoff). Production default is
  // Math.random(); tests pin it (e.g. () => 1) to assert exact delays.
  restartRng = Math.random,
  // Injectable seam for tests, mirroring mcpReadyProbe. Default reads the mtime
  // of the heartbeat file Memda's main thread touches every ~5s (see
  // packages/agent/lib/process-liveness.js) — both sides derive the same path from
  // MEMDA_INSTANCE_TAG. Returns { ok: true, ageMs } or { ok: false, code }.
  readHeartbeat = null,
  // Injectable clock, tests only (production default is real Date.now()).
  // Named `nowFn` internally (several functions below already declare a local
  // `const now = Date.now()`) — used for the sleep/wake tick-gap detection and
  // the crash-streak/backoff bookkeeping below; most other timestamps
  // in this module still use Date.now() directly.
  now: nowFn = () => Date.now(),
  crashLogPath = null,
  // test-only path seam for the restart-breadcrumb lifecycle journal,
  // mirroring crashLogPath above. Production derives the path from the same
  // instanceTag/memdaPort the heartbeat file uses (see lifecycleJournalFilePath()).
  lifecycleJournalPath = null,
  artifactAuthorityRegistry = defaultArtifactAuthorityRegistry,
  errorSink = createErrorSink({ name: 'memda-supervisor' }),
  // test-only path seam for the deps-repair marker/boot-failure
  // dir, mirroring crashLogPath/lifecycleJournalPath above. Production
  // derives it the same way (real ~/.memda/live-data on a real primary,
  // configDir-scoped otherwise — see memdaLiveDataDir()).
  liveDataDirPath = null,
  // Default ON in code (only an explicit '0' disables it) — mirrors
  // isDisabled/orphanReapEnabled's injection style.
  depsRepairEnabled = () => process.env.MEMDA_DEPS_REPAIR !== '0',
  // Injectable seams so tests can stub the whole classify+repair pipeline
  // (no real npm, no real fs marker races) while still driving the REAL
  // handleChildFailure control flow.
  classifyChildFailureFn = classifyChildFailure,
  attemptDepsRepairFn = attemptDepsRepair,
  readBootFailureFn = readBootFailure,
  // Start-limit knobs: after this many deps-classified failures at the
  // SAME manifestHash within this window, stop scheduling restarts.
  depsFailureLatchThreshold = 3,
  depsFailureLatchWindowMs = 600000,
}) {
  const mcpMonitorIntervalMs = boundedNumber(monitorIntervalInput, 5000, 0, 24 * 60 * 60 * 1000);
  const mcpMonitorProbeTimeoutMs = boundedNumber(monitorProbeTimeoutInput, 8000, 25, 15 * 60 * 1000);
  const mcpMonitorFailureThreshold = Math.trunc(boundedNumber(monitorFailureThresholdInput, 3, 1, 1000));
  const mcpMonitorRestartCooldownMs = boundedNumber(monitorRestartCooldownInput, 60000, 0, 24 * 60 * 60 * 1000);
  const defaultStartupGraceMs = boundedNumber(mcpReadyTimeoutMs, 30000, 0, 15 * 60 * 1000);
  const mcpMonitorStartupGraceMs = boundedNumber(monitorStartupGraceInput, defaultStartupGraceMs, 0, 15 * 60 * 1000);
  const livenessStaleMs = boundedNumber(livenessStaleMsInput, 90000, 10000, 3600000);
  // backoff-forever restart policy. See computeBackoffDelayMs().
  const restartBackoffBaseMs = boundedNumber(restartBackoffBaseMsInput, 5000, 100, 60000);
  const restartBackoffCapMs = boundedNumber(restartBackoffCapMsInput, 300000, restartBackoffBaseMs, 3600000);
  const restartStreakResetMs = boundedNumber(restartStreakResetMsInput, 600000, 0, 24 * 60 * 60 * 1000);
  const orphanReapGraceMs = boundedNumber(orphanReapGraceMsInput, 3000, 0, 60000);
  // clamp mirrors memda's own MEMDA_SHUTDOWN_DEADLINE_MS clamp
  // ([5000,120000] — see packages/agent/lib/teardown-stages.js) so the two knobs stay
  // comparable regardless of how either is configured.
  const childExitWaitMs = boundedNumber(childExitWaitMsInput, 16000, 5000, 120000);
  let intentionallyStopped = false;
  let starting = false;
  let child = null;
  let childPid = null;
  let childStartedAtMs = null;
  // once-per-spawn latch — appendLifecycleEvent('gateway_ready',
  // ...) fires the FIRST time this spawn's readiness tick observes the
  // gateway healthy (see the checkForegroundLedger tick in
  // runMcpReadinessCheck()), never again until the next spawnMemda() resets
  // it. Logging/journal-only.
  let gatewayReadyLogged = false;
  // (B11): pid of an ADOPTED daemon — one getStatus() discovered
  // already running (pid-file or `ps` title match) that this process
  // lifetime never spawned itself. There is no child.on('exit') possible for
  // a pid we didn't fork, so it gets NO exit-watcher; the monitor tick's own
  // isAlive(adoptedPid) poll (see runMcpReadinessCheck()) is the only
  // liveness signal available for it. Cleared the instant we own a real
  // spawned child (see spawnMemda()) — childPid always takes precedence.
  let adoptedPid = null;
  let lastBootAdoption = null;
  // the last respawn that found the on-disk pair protocol AHEAD of this CTM —
  // { ctm, memda } — else null. Sticky for the process lifetime and carried in every status answer
  // (see statusWithDiagnostics); it is the visible half of "we did not refuse, but you are skewed".
  let pairProtocolSkew = null;
  // the status GET's snapshot, declared HERE (not next to getStatusSnapshot())
  // because killAll/apiStop/restartQuiet — any of which may run before that statement — clear it.
  // `statusSnapshot` is the last computed status + its timestamp; `statusSnapshotInFlight` is the
  // single-flight slot concurrent getStatusSnapshot() callers share.
  let statusSnapshot = null; // { status, at }
  let statusSnapshotInFlight = null;
  let statusSnapshotGeneration = 0; // bumped by every invalidation; an older in-flight result is never stored
  const pidFacts = createPidFacts(); // pid -> { ownedRow, startedAtMs }; see lib/memda-supervisor-pid-facts.js
  // crash-streak/backoff state. CrashStreak counts consecutive
  // unexpected exits (reset once the child has stayed ready for
  // restartStreakResetMs — see markChildReady()/childBecameReadyAt).
  // recoveryHistory is a SEPARATE accounting of heartbeat/liveness-driven
  // recovery kills (Req #3) — it never feeds crashStreak directly, only its
  // own RECOVERY_BURST_MAX/RECOVERY_BURST_WINDOW_MS budget.
  let crashStreak = 0;
  let childBecameReadyAt = null;
  const childReadyListeners = new Set(); // !ready -> ready edge subscribers; a trigger, never a launch barrier.
  let recoveryHistory = [];
  const restartAccounting = createRestartAccounting(); // every real respawn, excl. Boot.
  const externalStopsRing = createExternalStopsRing(); // rolling 30-min external-signal-exit window.
  let exemptExitCount = 0;
  let exemptStreak = 0; // mirrors crashStreak (same formula/reset) for the exempt lane.
  // per-manifestHash timestamps of deps-classified failures that
  // did NOT get (or need) a fresh install attempt — i.e. attemptDepsRepair
  // returned {attempted:false} (marker already exists) or {ok:false}. Once
  // depsFailureLatchThreshold of these land within depsFailureLatchWindowMs
  // for the SAME hash, the supervisor stops scheduling restarts for that
  // cause (see handleChildFailure below). A NEW manifestHash (new code
  // arrived) starts its own empty bucket — no explicit "clear" needed, keyed
  // naturally by hash. apiStart() clears the whole map (manual start always
  // gets a clean slate — see its Req #7 crashStreak/recoveryHistory reset).
  let depsFailureTimestamps = new Map();
  // recoveryExitPid: set to the child's pid right before a recovery kill
  // (recoverFromMcpReadinessFailure) sends SIGTERM. The exit handler consumes
  // it once, scoped to that exact pid — mirroring how `intentionallyStopped`
  // suppresses the crash-streak bump today, but independent of it, so this
  // one expected exit is never mistaken for a real crash regardless of how
  // `intentionallyStopped` is sequenced around the kill+respawn (Req #3).
  let recoveryExitPid = null;
  // every pid killAll() has signalled. A supervisor-initiated kill is deliberate by
  // construction (Erlang/OTP: a child terminated by its supervisor is not a crash), so that pid's
  // exit schedules no restart and never grows crashStreak. Consumed by the exiting pid.
  const deliberateExitPids = new Set();
  // Monotonic counter bumped ONLY by apiStop()/
  // stopForProcessExit() — the two "user/process wants Memda off for good"
  // entry points (unlike apiStart/apiRestart/restartQuiet, which are
  // transient stop-then-restart operations recovery is allowed to race
  // against). recoverFromMcpReadinessFailure() snapshots this before
  // killAll() and bails out (no respawn) if it changed while killing —
  // a concurrent explicit stop must win.
  let stopGeneration = 0;
  // Single pending "come back from backoff" timer. Only ever one at a time —
  // scheduleRestart() always clears any prior timer first. Kept alongside a
  // deadline/delay snapshot purely for status visibility (next_restart_at,
  // restart_backoff_ms); the invariant this module maintains is: whenever the
  // child is dead and the supervisor isn't intentionally stopped/disabled,
  // this timer is pending.
  let restartTimer = null;
  let nextRestartAtMs = null;
  let currentBackoffMs = null;
  let lastNativeHealth = null;
  let lastNativeHealthAt = 0;
  let lastStartError = null;
  // A child exit is claimed synchronously, but dependency evidence and any
  // repair verdict are asynchronous. Status readers wait for this promise so
  // they never observe a half-applied lifecycle transition.
  let pendingChildFailure = null;
  let childFailureAuthorityGeneration = 0;
  let lastMcpReady = null;
  let lastSelfHealProbeAt = 0;
  let mcpGeneration = 0;
  let mcpMonitorTimer = null;
  let mcpReadinessCheckPromise = null;
  let mcpRecoveryPromise = null;
  let consecutiveMcpFailures = 0;
  let mcpMonitorChecks = 0;
  let mcpMonitorRecoveries = 0;
  let lastMcpMonitorAt = 0;
  let lastMcpMonitorDurationMs = 0;
  let lastMcpRecoveryAt = 0;
  let lastMcpRecoveryDurationMs = 0;
  let lastMcpMonitorOutcome = 'not_started';
  // liveness state. DegradedSince tracks how long the daemon has been
  // MCP-not-ready without being killed (probe failures alone never kill —
  // see runMcpReadinessCheck); lastKillReason/lastHeartbeatAgeMs are surfaced
  // on mcpMonitorSnapshot() for the UI/incident log.
  let degradedSince = null;
  let lastKillReason = null;
  let lastHeartbeatAgeMs = null;
  let warnedMissingHeartbeatOnce = false;
  // Sleep/wake guard. The monitor's own setInterval stops
  // firing during macOS sleep same as Memda's heartbeat writer does — on
  // wake, both timers are equally "overdue", so a naive staleness check races
  // the two and can SIGTERM a healthy daemon whose only crime was sleeping
  // with the laptop. lastMonitorTickAtMs tracks this loop's own cadence; a
  // tick gap far bigger than its configured interval means the wall clock
  // jumped (sleep/wake or heavy descheduling), not that anything is wedged.
  let lastMonitorTickAtMs = null;
  let livenessWakeGraceUntilMs = 0;
  // boot-time orphan reap bookkeeping (see reapOrphanMemdaProcesses()).
  let orphansReapedTotal = 0;
  let lastOrphanReapAt = null;
  let lastOrphanReapResult = null;
  // the opportunistic /healthz readings cache + its
  // mcpMonitorSnapshot fields moved verbatim to memda-supervisor-snapshot.js.
  const healthzReadings = createHealthzReadings();

  const pidFile = () => path.join(configDir, 'memda.pid');
  const processTitle = () => formatProcessTitle('memda', instanceTag || 'primary');
  const processTitles = () => processTitleCandidates('memda', instanceTag || 'primary');
  const AGENT_DIR_FROM_CTM = path.relative(path.resolve(__dirname, '..'), path.resolve(__dirname, '..', '..', 'agent')), memdaDir = () => path.join(ctmDir, AGENT_DIR_FROM_CTM); // ctm dir -> agent dir as the two packages sit in THIS tree (tools: ../agent; the oss export rewrites both __dirname walks, giving ../agent), so a ctmDir parameter keeps working in either layout

  function _nativeErrorPayload(health) {
    const h = health || lastNativeHealth || {};
    return {
      ok: false,
      code: h.code || 'memda_native_dependency_failed',
      message: h.message || 'Memda native dependency check failed.',
      nativeDependency: h,
    };
  }

  // 5000ms (was 1000ms) — the startup probe's default per-request timeout. The
  // old 1000ms default was shorter than the 5000ms MCP tool budget the probe
  // itself exercises (memda_memory_status), so a legitimately busy-but-healthy
  // daemon could never win a single request during startup.
  function requestMcpJson(message, { timeoutMs = 5000 } = {}) {
    const body = JSON.stringify(message);
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: memdaPort,
        path: '/mcp',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'MCP-Protocol-Version': '2025-06-18',
          ...(memdaToken ? { Authorization: `Bearer ${memdaToken}` } : {}), 'X-Memda-Memory-Client': 'supervisor', 'X-Memda-Memory-Surface': 'health', // (M9): the supervisor's own readiness probe tags the fixed supervisor/health telemetry labels on the ACTUAL request options (auth and budgets unchanged); the daemon honours them only over a valid bearer on loopback.
        },
        timeout: timeoutMs,
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`Memda MCP returned HTTP ${res.statusCode}: ${raw.slice(0, 300)}`));
            return;
          }
          try {
            const parsed = raw.trim() ? JSON.parse(raw) : null;
            if (parsed?.error) reject(new Error(`Memda MCP JSON-RPC error: ${parsed.error.message || parsed.error.code}`));
            else resolve(parsed);
          } catch (err) {
            reject(new Error(`Memda MCP returned invalid JSON: ${err.message}`));
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error('Memda MCP readiness request timed out')));
      req.on('error', reject);
      req.end(body);
    });
  }

  async function defaultMcpReadyProbe({
    requestMcpJson: injectedRequestMcpJson = requestMcpJsonOverride || requestMcpJson,
    deadlineMs = mcpMonitorProbeTimeoutMs,
  } = {}) {
    const deadlineAt = Date.now() + Math.max(25, Number(deadlineMs) || mcpMonitorProbeTimeoutMs);
    const requestBeforeDeadline = (message) => {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        const error = new Error('Memda MCP readiness probe deadline exceeded');
        error.code = 'memda_mcp_probe_deadline';
        throw error;
      }
      let timer;
      return Promise.race([
        injectedRequestMcpJson(message, { timeoutMs: Math.min(5000, remainingMs) }),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            const error = new Error('Memda MCP readiness probe deadline exceeded');
            error.code = 'memda_mcp_probe_deadline';
            reject(error);
          }, remainingMs);
          timer.unref?.();
        }),
      ]).finally(() => clearTimeout(timer));
    };
    const init = await requestBeforeDeadline({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'ctm-memda-supervisor', version: '1.0.0' },
      },
    });
    if (init?.result?.serverInfo?.name !== 'memda') {
      throw new Error('Memda MCP initialize did not return serverInfo.name=memda');
    }
    const tools = await requestBeforeDeadline({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });
    const list = tools?.result?.tools;
    if (!Array.isArray(list) || !list.some(tool => tool?.name === 'memda_memory_status')) {
      throw new Error('Memda MCP tools/list did not include memda_memory_status');
    }
    const status = await requestBeforeDeadline({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'memda_memory_status', arguments: {} },
    });
    const result = status?.result || {};
    if (result.isError) {
      const text = String(
        result.content?.find?.((item) => item?.type === 'text' && item.text)?.text || '',
      ).slice(0, 320);
      const error = new Error(
        `Memda MCP memda_memory_status returned an error result${text ? `: ${text}` : ''}`,
      );
      error.code = /deferred by resource governor/i.test(text)
        ? 'memda_mcp_tool_deferred'
        : 'memda_mcp_probe_failed';
      error.toolError = { text };
      throw error;
    }
    let structured = result.structuredContent;
    if (!structured && Array.isArray(result.content)) {
      const text = result.content.find(item => item?.type === 'text' && item.text)?.text;
      if (text) {
        try { structured = JSON.parse(text); } catch { /* expected: malformed MCP tool-result JSON falls through to the !structured guard below, which raises a clear error */ }
      }
    }
    if (!structured || typeof structured !== 'object') {
      throw new Error('Memda MCP memda_memory_status did not return structured health');
    }
    if (structured.ok === false) {
      throw new Error(`Memda MCP memda_memory_status is not healthy: ${structured.code || structured.error || 'unknown'}`);
    }
    return {
      ok: true,
      toolCount: list.length,
      memoryStatusOk: true,
      permissionAuthority: structured.permissionAuthority || null,
      // (T3): the child's OWN loaded-capability report, normalized (null when the
      // daemon is an older/other build that reports none). It is carried, never asserted on: a
      // missing or incompatible report is not a readiness failure, so liveness and the
      // permissionAuthority pairing above are untouched.
      memory: normalizeObservedReport(structured.memory, 'memda'),
    };
  }

  function pairPermissionAuthority(result, pid) {
    const descriptor = result?.permissionAuthority;
    if (!descriptor) {
      artifactAuthorityRegistry.clear('authority_descriptor_missing');
      return { ok: false, reason: 'authority_descriptor_missing' };
    }
    return artifactAuthorityRegistry.pair(descriptor, {
      expectedPid: pid,
      expectedInstanceTag: instanceTag,
      supervisorGeneration: mcpGeneration,
    });
  }

  // Both sides derive this path independently from the tag spawnMemda() sets
  // as MEMDA_INSTANCE_TAG on the child's env — no handshake needed. Keep in
  // sync with packages/agent/lib/process-liveness.js:heartbeatFilePath().
  function heartbeatFilePath() {
    return path.join(os.homedir(), '.memda', 'run', `memda-heartbeat-${instanceTag || String(memdaPort)}`);
  }

  function defaultReadHeartbeat() {
    const filePath = heartbeatFilePath();
    try {
      const stat = fs.statSync(filePath);
      return { ok: true, ageMs: Math.max(0, Date.now() - stat.mtimeMs) };
    } catch (err) {
      return { ok: false, code: err?.code === 'ENOENT' ? 'missing' : 'unreadable', message: err?.message, path: filePath };
    }
  }

  // A DEV CTM instance (its own scratch
  // CTM_DATA_DIR — see server.js/lib/server-config.js CONFIG_DIR — spawning
  // a REAL memda child via the real `spawn`, no test involved at all) could
  // fall through to the "real ~/.memda" branch below, since
  // `spawnProcess === spawn` and NODE_TEST_CONTEXT are both true only for
  // ambient test detection, not dev-vs-primary detection. That leaked a
  // memda-lifecycle-<tag>.jsonl (and a crash-<tag>.log) into the REAL ~/.memda/logs.
  //
  // A primary's launchd plist sets CTM_DATA_DIR to the canonical data dir, so
  // "CTM_DATA_DIR is unset" is not the right test; "resolves to the canonical
  // data directory" is. Now
  // shares the exact same canonical-path-equality predicate
  // lib/ctm-boot-lifecycle.js uses for CTM's own journal (isPrimaryCtmInstance,
  // imported above) — one predicate, not two copies that can drift apart
  // again — ANDed with the supervisor-specific spawnProcess-faked test gate.
  function isRealHomeSafe() {
    return spawnProcess === spawn && isPrimaryCtmInstance({ configDir });
  }

  // restart-breadcrumb journal. Same tag derivation as
  // heartbeatFilePath() above (instanceTag falling back to the port) so
  // dev/primary instances never interleave in the same file — mirror this on
  // the memda daemon side if you touch it (see packages/agent/lib/lifecycle-journal.js).
  // Test safety: unlike the crash-log branch below (only reached from
  // spawnMemda(), which every test that exercises it already fakes), this
  // journal is appended from many more call sites (apiStop, handleAdoptedExit,
  // recovery, ...) that plenty of existing tests hit WITHOUT overriding
  // spawnProcess. Gate the real-homedir branch on NODE_TEST_CONTEXT too —
  // `node --test` stamps this into every test process (see
  // lib/main-db-census.js) — so no test, present or future, can ever land a
  // write under the real ~/.memda just by forgetting to fake spawnProcess.
  function lifecycleJournalFilePath() {
    const fileName = `memda-lifecycle-${instanceTag || String(memdaPort)}.jsonl`;
    return lifecycleJournalPath || (
      isRealHomeSafe()
        ? path.join(os.homedir(), '.memda', 'logs', fileName)
        : path.join(configDir, fileName)
    );
  }

  // the daemon's own live-data dir (see
  // packages/agent/lib/boot-preflight.js's defaultLiveDataDir) — where it writes
  // boot-failure.json, and where the deps-repair marker files live. Same
  // isRealHomeSafe() test-safety gate as crashLogPath/lifecycleJournalPath
  // above: only a real primary instance touches the real ~/.memda/live-data.
  function memdaLiveDataDir() {
    return liveDataDirPath || (
      isRealHomeSafe()
        ? path.join(os.homedir(), '.memda', 'live-data')
        : path.join(configDir, 'live-data')
    );
  }

  // null when no MCP verdict has landed yet; 'ok'/'degraded' otherwise — a
  // cheap summary of lastMcpReady for the journal line, not the full payload.
  function lifecycleProbeState() {
    if (!lastMcpReady) return null;
    return lastMcpReady.ok ? 'ok' : 'degraded';
  }

  // A journal line used to report lastHeartbeatAgeMs,
  // which is only refreshed once per mcpMonitorIntervalMs tick (default 5s) —
  // stale by up to a full interval at the exact moment of a spawn/exit/kill.
  // defaultReadHeartbeat does one cheap, synchronous filesystem stat at call
  // time — used here directly rather than the possibly-injected/async
  // `readHeartbeat` seam meant for liveness decisions, which this
  // diagnostic-only field has no business depending on. defaultReadHeartbeat
  // already catches everything internally and returns an ok/not-ok result
  // (never throws), so the cached value is only ever used as a fallback when
  // the fresh read comes back not-ok (e.g. the heartbeat file doesn't exist
  // yet this early in boot).
  function currentHeartbeatAgeMs() {
    const state = defaultReadHeartbeat();
    if (state && state.ok && Number.isFinite(state.ageMs)) return state.ageMs;
    return Number.isFinite(lastHeartbeatAgeMs) ? lastHeartbeatAgeMs : null;
  }

  // Appends one JSON line per child lifecycle transition (spawn/ready/exit/
  // kill/api_stop/api_start) so a post-mortem can answer "why was I
  // restarted" without guessing. Best-effort — appendLifecycleLine() never
  // throws — so a broken/read-only ~/.memda can never affect supervision.
  function appendLifecycleEvent(event, fields = {}) {
    appendLifecycleLine(lifecycleJournalFilePath(), {
      ts: new Date(nowFn()).toISOString(),
      event,
      pid: fields.pid ?? null,
      exit_code: fields.exit_code ?? null,
      signal: fields.signal ?? null,
      uptime_s: fields.uptime_s ?? null,
      restart_n: fields.restart_n ?? crashStreak,
      trigger: fields.trigger ?? null,
      probe_state: lifecycleProbeState(),
      heartbeat_age_ms: currentHeartbeatAgeMs(),
      probe_code: fields.probe_code ?? null,
      message: fields.message ?? null,
      // exit-classification breadcrumb — 'external_signal',
      // 'crash', 'exempt_restart', 'spawn_failed', or null for non-exit events.
      exit_kind: fields.exit_kind ?? null,
      // the actual signal name that drove an external_signal
      // exit (from Node's own signal arg, or the daemon's shutdown-reason
      // file when Node reported signal:null) — null otherwise.
      signal_received: fields.signal_received ?? null,
      gateway_collateral: event === 'kill' ? true : null, // kill takes:3458 down too.
      // only the 'gateway_ready' event ever sets this (see the
      // ledger tick in runMcpReadinessCheck()) — null for every other event.
      ms_since_spawn: fields.ms_since_spawn ?? null,
      // bounded code identity/memory evidence, only where the caller OBSERVED it (see the
      // gateway_ready tick); null everywhere else, never inferred from disk or a tools/list.
      code_memory: fields.code_memory ?? null,
      // only the 'pair_protocol_skew' event sets these — the CTM boot protocol and the
      // on-disk value the spawn about to run will require; null on every other event.
      ctm: fields.ctm ?? null,
      memda: fields.memda ?? null,
    });
  }

  // the actual /healthz-parsing logic (including
  // the gatewayRunning passthrough) now lives in
  // lib/memda-foreground-ledger-probe.js — extracted purely to keep this
  // file under its file-size ratchet. This wrapper only supplies the two
  // instance values (memdaPort/memdaToken) that function needs, so
  // `checkForegroundLedger || defaultCheckForegroundLedger` (see the tick
  // below) keeps its existing zero-arg call shape.
  function defaultCheckForegroundLedger() {
    return probeForegroundLedger(memdaPort, memdaToken);
  }

  async function waitForMcpReady(pid, source, options = {}) {
    const timeoutMs = Math.max(0, Number(options.timeoutMs ?? mcpReadyTimeoutMs));
    const retryMs = Math.max(25, Number(options.retryMs ?? mcpReadyRetryMs));
    const deadline = Date.now() + timeoutMs;
    const startedAt = Date.now();
    const probe = mcpReadyProbe || defaultMcpReadyProbe;
    let attempts = 0;
    let lastErr = null;

    while (attempts === 0 || Date.now() <= deadline) {
      attempts += 1;
      if (pid && !isAlive(pid)) {
        lastMcpReady = {
          ok: false,
          code: 'memda_exited_before_mcp_ready',
          message: `Memda process ${pid} exited before MCP became ready.`,
          pid,
          source,
          attempts,
          elapsedMs: Date.now() - startedAt,
        };
        lastStartError = {
          ok: false,
          code: lastMcpReady.code,
          message: lastMcpReady.message,
        };
        return lastMcpReady;
      }
      try {
        const result = await probe({
          pid,
          port: memdaPort,
          token: memdaToken,
          source,
          requestMcpJson: requestMcpJsonOverride || requestMcpJson,
          deadlineMs: Math.min(
            mcpMonitorProbeTimeoutMs,
            Math.max(25, deadline - Date.now()),
          ),
        });
        if (result && typeof result === 'object' && result.ok === false) {
          const probeErr = new Error(result.message || result.error || result.code || 'Memda MCP readiness probe failed');
          probeErr.code = result.code || 'memda_mcp_ready_failed';
          throw probeErr;
        }
        lastMcpReady = {
          ok: true,
          code: 'ok',
          message: 'Memda MCP is ready.',
          pid,
          source,
          attempts,
          elapsedMs: Date.now() - startedAt,
          ...(result && typeof result === 'object' ? result : {}),
        };
        lastStartError = null;
        pairPermissionAuthority(result, pid);
        markChildReady();
        return lastMcpReady;
      } catch (err) {
        lastErr = err;
      }
      if (Date.now() > deadline) break;
      await sleep(retryMs);
    }

    const toolDeferred = lastErr?.code === 'memda_mcp_tool_deferred';
    lastMcpReady = {
      ok: false,
      code: toolDeferred ? 'memda_mcp_tool_deferred' : 'memda_mcp_ready_timeout',
      message: toolDeferred
        ? lastErr.message
        : `Memda process ${pid || 'unknown'} did not become MCP-ready within ${timeoutMs}ms: ${lastErr?.message || 'unknown error'}`,
      pid: pid || null,
      source,
      attempts,
      elapsedMs: Date.now() - startedAt,
      lastError: lastErr ? { message: lastErr.message, code: lastErr.code || '' } : null,
    };
    lastStartError = {
      ok: false,
      code: lastMcpReady.code,
      message: lastMcpReady.message,
    };
    try {
      telemetry.track('memda_mcp_ready_failed', {
        source: source || 'unknown',
        code: lastMcpReady.code,
        attempts,
        elapsed_ms: lastMcpReady.elapsedMs,
        message: String(lastMcpReady.message || '').slice(0, 240),
      });
    } catch { /* expected: best-effort telemetry; a track() failure must never block returning lastMcpReady */ }
    return lastMcpReady;
  }

  // non-exempt-only meaning pinned; logic in memda-restart-accounting.js.
  function restartsLastHour(nowMs = nowFn()) { return restartAccounting.restartsLastHour(nowMs); }

  function exemptRestartsLastHour(nowMs = nowFn()) { return restartAccounting.exemptRestartsLastHour(nowMs); }

  // raises memda_restart_storm (deduped) at 3+ combined restarts/30min.
  function maybeRaiseRestartStormIncident(nowMs) {
    const due = restartAccounting.raiseStormIfDue(nowMs);
    if (!due) return;
    const message = `Memda has restarted ${due.windowCount} times (exempt + crash combined) in the last 30 minutes.`;
    console.error(`[memda] memda_restart_storm: ${message}`);
    appendLifecycleEvent('incident', { trigger: 'memda_restart_storm', message });
    try { telemetry.track('memda_restart_storm', { window_count: due.windowCount, restart_storm_raised_count: due.raisedCount }); } catch { /* expected: best-effort telemetry; must never block the already-decided storm raise */ }
  }

  function mcpMonitorSnapshot(currentPid = null) {
    return {
      enabled: mcpMonitorIntervalMs > 0,
      interval_ms: Math.max(0, mcpMonitorIntervalMs),
      probe_timeout_ms: Math.max(25, mcpMonitorProbeTimeoutMs),
      failure_threshold: Math.max(1, mcpMonitorFailureThreshold),
      restart_cooldown_ms: Math.max(0, mcpMonitorRestartCooldownMs),
      startup_grace_ms: Math.max(0, mcpMonitorStartupGraceMs),
      liveness_stale_ms: livenessStaleMs,
      heartbeat_ms_ago: lastHeartbeatAgeMs,
      degraded_since: degradedSince != null ? new Date(degradedSince).toISOString() : null,
      last_kill_reason: lastKillReason,
      liveness_wake_grace_until: livenessWakeGraceUntilMs ? new Date(livenessWakeGraceUntilMs).toISOString() : null,
      generation: mcpGeneration,
      checks: mcpMonitorChecks,
      consecutive_failures: consecutiveMcpFailures,
      recoveries: mcpMonitorRecoveries,
      check_in_flight: !!mcpReadinessCheckPromise,
      recovery_in_flight: !!mcpRecoveryPromise,
      last_check_at: lastMcpMonitorAt ? new Date(lastMcpMonitorAt).toISOString() : null,
      last_check_ms: lastMcpMonitorDurationMs,
      last_outcome: lastMcpMonitorOutcome,
      last_recovery_at: lastMcpRecoveryAt ? new Date(lastMcpRecoveryAt).toISOString() : null,
      last_recovery_ms: lastMcpRecoveryDurationMs,
      // backoff-forever restart policy (Req #7).
      crash_streak: crashStreak,
      exempt_exit_count: exemptExitCount,
      exempt_streak: exemptStreak, // disjoint from crashStreak.
      recovery_count_window: recoveryHistory.filter(t => nowFn() - t < RECOVERY_BURST_WINDOW_MS).length,
      restarts_last_hour: restartsLastHour(), // golden-four signal, non-exempt only.
      exempt_restarts_last_hour: exemptRestartsLastHour(),
      restart_storm_raised_count: restartAccounting.snapshot().restartStormRaisedCount,
      last_restart_storm_at: restartAccounting.snapshot().lastRestartStormAtMs != null ? new Date(restartAccounting.snapshot().lastRestartStormAtMs).toISOString() : null,
      next_restart_at: nextRestartAtMs ? new Date(nextRestartAtMs).toISOString() : null,
      restart_backoff_ms: currentBackoffMs,
      // boot-time orphan reap (see reapOrphanMemdaProcesses()).
      orphans_reaped: orphansReapedTotal,
      last_orphan_reap_at: lastOrphanReapAt ? new Date(lastOrphanReapAt).toISOString() : null,
      last_orphan_reap_result: lastOrphanReapResult,
      // (B11): visibility into adopted-daemon supervision. `adopted_pid`
      // is non-null while we're tracking a daemon we didn't spawn ourselves;
      // `unsupervised` is true only in the (should-be-rare) case monitoring
      // itself is disabled (mcpMonitorIntervalMs<=0), so an adopted daemon
      // has NO liveness poll at all — surfaced rather than silently dropped.
      adopted_pid: adoptedPid,
      unsupervised: !!(adoptedPid && mcpMonitorIntervalMs <= 0),
      // the opportunistic /healthz readings + their
      // ages (moved verbatim to memda-supervisor-snapshot.js).
      ...healthzSnapshotFields(healthzReadings, { nowFn, currentPid, mcpGeneration }),
    };
  }

  function stopMcpReadinessMonitor() {
    if (!mcpMonitorTimer) return false;
    clearInterval(mcpMonitorTimer);
    mcpMonitorTimer = null;
    return true;
  }

  function ensureMcpReadinessMonitor() {
    if (mcpMonitorTimer || mcpMonitorIntervalMs <= 0) return false;
    mcpMonitorTimer = setInterval(() => {
      runMcpReadinessCheck().catch((error) => {
        console.error(`[memda] MCP readiness monitor failed: ${error.message}`);
      });
    }, Math.max(250, mcpMonitorIntervalMs));
    mcpMonitorTimer.unref?.();
    return true;
  }

  async function recoverFromMcpReadinessFailure() {
    if (mcpRecoveryPromise) return mcpRecoveryPromise;
    const now = nowFn();
    const cooldownMs = Math.max(0, mcpMonitorRestartCooldownMs);
    if (lastMcpRecoveryAt && now - lastMcpRecoveryAt < cooldownMs) {
      lastMcpMonitorOutcome = 'restart_cooldown';
      return { ok: false, skipped: 'restart_cooldown' };
    }
    if (intentionallyStopped || isDisabled()) {
      lastMcpMonitorOutcome = 'intentionally_stopped';
      return { ok: false, skipped: 'intentionally_stopped' };
    }

    // (Req #3): recovery kills get their OWN budget, separate from the
    // crash-exit backoff streak below — a normal recovery never touches
    // crashStreak. The 60s cooldown above still spaces individual recoveries;
    // on top of that, no more than RECOVERY_BURST_MAX may run inside
    // RECOVERY_BURST_WINDOW_MS. Past that budget we stop trusting
    // "kill+respawn right now" and fold this into the same exponential
    // backoff ordinary crashes use — NOT dropped/disarmed the way the old
    // `memda_mcp_recovery_rate_limited` branch silently set
    // intentionallyStopped=true with nothing left to bring it back.
    recoveryHistory = recoveryHistory.filter(t => now - t < RECOVERY_BURST_WINDOW_MS);
    const overRecoveryBudget = recoveryHistory.length >= RECOVERY_BURST_MAX;

    lastMcpRecoveryAt = now;
    recoveryHistory.push(now);
    mcpMonitorRecoveries += 1;
    const recoveryStartedAt = Date.now();
    // Captured BEFORE killAll() so we can tell, after it
    // resolves, whether an explicit apiStop()/stopForProcessExit() ran
    // concurrently — a real "the user asked Memda to stay off" intent must
    // win over recovery's own respawn, which would otherwise blindly flip
    // `intentionallyStopped` back to false regardless of what happened while
    // it was awaiting the kill.
    const stopGenerationAtStart = stopGeneration;
    mcpRecoveryPromise = (async () => {
      intentionallyStopped = true;
      // Scoped, one-shot flag: this specific pid's upcoming exit is expected
      // and must never bump crashStreak, independent of how
      // `intentionallyStopped` gets sequenced around the kill+respawn below
      // (Req #3).
      recoveryExitPid = childPid;
      appendLifecycleEvent('kill', { pid: childPid, trigger: 'recovery' });
      await killAll();
      if (stopGeneration !== stopGenerationAtStart) {
        // A concurrent apiStop()/stopForProcessExit() ran while we were
        // killing — it must win: leave the supervisor stopped, no respawn.
        lastMcpMonitorOutcome = 'stopped_during_recovery';
        return { ok: false, skipped: 'stopped_during_recovery' };
      }
      if (isDisabled()) {
        lastMcpMonitorOutcome = 'disabled_during_recovery';
        return { ok: false, skipped: 'disabled' };
      }
      intentionallyStopped = false;

      if (overRecoveryBudget) {
        // The daemon is still provably wedged — the kill above was correct —
        // but we've exceeded the recovery quota, so the RESPAWN shifts to the
        // crash backoff schedule instead of happening immediately.
        childBecameReadyAt = null;
        crashStreak += 1;
        const delayMs = computeBackoffDelayMs(crashStreak);
        lastMcpMonitorOutcome = 'recovery_backoff_scheduled';
        scheduleRestart(delayMs, 'recovery_over_budget');
        try {
          telemetry.track('memda_mcp_readiness_recovery', {
            ok: false,
            over_budget: true,
            generation: mcpGeneration,
            crash_streak: crashStreak,
            backoff_ms: delayMs,
          });
        } catch { /* expected: best-effort telemetry; a track() failure must never block the already-decided recovery-budget-exceeded backoff */ }
        return { ok: false, skipped: 'recovery_budget_exceeded', backoffMs: delayMs };
      }

      // spawnMemda() can throw synchronously.
      // Without this, the throw would reject this whole async IIFE — which
      // `runMcpReadinessCheck()` returns directly, so the rejection would
      // propagate to the monitor's own `.catch(console.error)` with NO
      // restart timer ever scheduled: Memda dead forever, silently.
      let pid;
      try {
        pid = spawnMemda('mcp_readiness_recovery');
      } catch (err) {
        console.error(`[memda] Recovery respawn failed to spawn: ${err?.message || err}`);
        lastStartError = {
          ok: false,
          code: err?.code || 'memda_recovery_spawn_failed',
          message: err?.message || String(err),
        };
        childBecameReadyAt = null;
        crashStreak += 1;
        const delayMs = computeBackoffDelayMs(crashStreak);
        lastMcpMonitorOutcome = 'recovery_spawn_failed';
        scheduleRestart(delayMs, 'recovery_spawn_failed');
        try {
          telemetry.track('memda_mcp_readiness_recovery', {
            ok: false,
            spawn_failed: true,
            generation: mcpGeneration,
            crash_streak: crashStreak,
            backoff_ms: delayMs,
          });
        } catch { /* expected: best-effort telemetry; a track() failure must never block the already-decided recovery-spawn-failed backoff */ }
        return { ok: false, skipped: 'recovery_spawn_failed', backoffMs: delayMs };
      }
      const ready = await waitForMcpReady(pid, 'mcp_readiness_recovery');
      if (ready.ok) {
        consecutiveMcpFailures = 0;
        lastMcpMonitorOutcome = 'recovered';
      } else {
        lastMcpMonitorOutcome = 'recovery_not_ready';
      }
      try {
        telemetry.track('memda_mcp_readiness_recovery', {
          ok: !!ready.ok,
          generation: mcpGeneration,
          consecutive_failures: consecutiveMcpFailures,
        });
      } catch { /* expected: best-effort telemetry; a track() failure must never block returning the readiness result */ }
      return ready;
    })().finally(() => {
      lastMcpRecoveryDurationMs = Date.now() - recoveryStartedAt;
      mcpRecoveryPromise = null;
    });
    return mcpRecoveryPromise;
  }

  function runMcpReadinessCheck(options = {}) {
    if (mcpReadinessCheckPromise) return mcpReadinessCheckPromise;
    mcpReadinessCheckPromise = (async () => {
      // Sleep/wake guard. This monitor loop is itself driven by a
      // setInterval that stops firing during macOS sleep, same as Memda's
      // heartbeat writer — on wake both are equally overdue, so comparing
      // heartbeat mtime against post-wake "now" alone would race a healthy
      // daemon into a SIGTERM. Detect the supervisor's OWN tick gap first: if
      // it is far larger than its configured cadence, the wall clock jumped
      // (sleep/wake or heavy descheduling) and any stale-heartbeat kill below
      // must be suppressed for one liveness-stale-interval to let the writer
      // catch back up.
      const tickAt = nowFn();
      if (lastMonitorTickAtMs != null) {
        const tickGapMs = tickAt - lastMonitorTickAtMs;
        if (tickGapMs > Math.max(3 * mcpMonitorIntervalMs, 30000)) {
          livenessWakeGraceUntilMs = tickAt + livenessStaleMs;
          console.warn(`[memda] monitor observed a ${tickGapMs}ms tick gap (sleep/wake?) — suppressing liveness kill for ${livenessStaleMs}ms`);
        }
      }
      lastMonitorTickAtMs = tickAt;

      if (intentionallyStopped || isDisabled()) {
        lastMcpMonitorOutcome = 'intentionally_stopped';
        return { ok: false, skipped: 'intentionally_stopped' };
      }
      const pid = options.pid || childPid || readPidFile(pidFile), observedGeneration = mcpGeneration; // captured BEFORE this tick's awaits — it attributes to the generation it OBSERVED, not the one it finished under
      if (!pid || !isAlive(pid)) {
        // (B11): an ADOPTED daemon (no child.on('exit') possible — see
        // adoptedPid above) that just vanished gets NO other liveness signal
        // than this tick's kill(pid,0) failing. Route it through the same
        // crash-streak/backoff bookkeeping a spawned child's exit handler
        // uses, instead of silently doing nothing (the B11 bug).
        if (!childPid && adoptedPid != null && !isAlive(adoptedPid)) {
          handleAdoptedExit(adoptedPid);
        }
        lastMcpMonitorOutcome = 'no_live_process';
        return { ok: false, skipped: 'no_live_process' };
      }
      if (!childPid) {
        // This pid is not a child we spawned ourselves this process lifetime
        // — remember it (whether freshly discovered via readPidFile() on a
        // plain interval tick, or passed explicitly by getStatus()'s
        // self-heal probe) so a LATER tick can detect it disappearing above.
        adoptedPid = pid;
      }
      const startupAgeMs = pid === childPid && childStartedAtMs ? Date.now() - childStartedAtMs : Infinity;
      if (
        options.ignoreStartupGrace !== true
        && lastMcpReady?.ok !== true
        && startupAgeMs < Math.max(0, mcpMonitorStartupGraceMs)
      ) {
        // Startup grace covers the heartbeat-staleness kill too (Req #7): the
        // heartbeat file may not exist yet this early in boot, and that's fine.
        lastMcpMonitorOutcome = 'startup_grace';
        return { ok: false, skipped: 'startup_grace' };
      }

      // A read-only status-poll self-heal probe (statusWithDiagnostics
      // passes trackCounters:false) must NEVER mutate the counters the monitor
      // loop's OWN scheduled tick uses for degraded/threshold accounting — a
      // user hammering /api/services/status would otherwise be able to push
      // consecutiveMcpFailures toward the degraded threshold just by polling.
      // It still performs the real probe (so a self-heal can still refresh
      // lastMcpReady/adoption-liveness), it just doesn't count toward the
      // counters only the interval monitor's own tick may advance.
      const trackCounters = options.trackCounters !== false;
      const startedAt = Date.now();
      lastMcpMonitorAt = startedAt;
      if (trackCounters) mcpMonitorChecks += 1;
      const result = await mcpReadyProbeOnce({
        pid,
        source: options.source || 'continuous_watchdog',
        timeoutMs: Math.max(25, mcpMonitorProbeTimeoutMs),
      });
      lastMcpMonitorDurationMs = Date.now() - startedAt;

      if (result.ok) {
        if (trackCounters) {
          consecutiveMcpFailures = 0;
          degradedSince = null;
        }
        lastMcpMonitorOutcome = 'ready';
        markChildReady();
      } else {
        if (trackCounters) consecutiveMcpFailures += 1;
        lastMcpReady = {
          ...result,
          ok: false,
          generation: mcpGeneration,
          consecutiveFailures: consecutiveMcpFailures,
          elapsedMs: lastMcpMonitorDurationMs,
        };
        lastMcpMonitorOutcome = 'not_ready';
        // MCP probe failures alone NEVER kill (Req #5) — past the
        // threshold they only mark the status degraded. memda-repair.js
        // already raises the memda_mcp_not_ready incident off mcpReady.ok
        // being false, so the failure stays user-visible without a kill.
        if (trackCounters && degradedSince == null && consecutiveMcpFailures >= Math.max(1, mcpMonitorFailureThreshold)) {
          degradedSince = nowFn();
          const code = lastMcpReady.code || 'memda_mcp_probe_failed';
          const message = String(lastMcpReady.message || 'Memda MCP is not ready').slice(0, 320);
          console.warn(`[memda-supervisor] mcp degraded: ${code} ${message}`);
          appendLifecycleEvent('degraded', {
            pid,
            trigger: options.source || 'continuous_watchdog',
            probe_code: code,
            message,
          });
        }
      }

      // (#6, Wave-0 carry-note): opportunistically refresh the
      // foreground-ledger fail-open marker off the same tick — cheap (one
      // extra GET /healthz, no MCP tool-call budget involved) and skipped
      // entirely for read-only status polls (trackCounters:false) so a
      // user refreshing the services page never adds outbound requests.
      if (trackCounters) {
        try {
          const ledgerStatus = await (checkForegroundLedger || defaultCheckForegroundLedger)({ pid, port: memdaPort, token: memdaToken });
          if (ledgerStatus && ledgerStatus.ok) {
            // field-present-only merge (moved verbatim
            // to memda-supervisor-snapshot.js) — an older injected/faked
            // checkForegroundLedger that returns `{ok, ledgerError}` alone must not
            // blank out a previously cached reading.
            applyLedgerStatus(healthzReadings, ledgerStatus, { nowFn, pid, generation: observedGeneration });
            // one lifecycle row the FIRST time this spawn's
            // gateway answers healthy — mirrors mcp-gateway-client.js's own
            // "ready" log line, but on the CTM-supervisor side of the boot
            // sequence.
            if (observedGeneration === mcpGeneration && shouldLogGatewayReady(gatewayReadyLogged, ledgerStatus.gatewayRunning)) {
              gatewayReadyLogged = true;
              appendLifecycleEvent('gateway_ready', withGatewayMemory(gatewayReadyFields(pid, childStartedAtMs), ledgerStatus.code, pid));
            }
          }
        } catch { /* expected: best-effort ledger-status merge; never affects readiness/liveness */ }
      }

      // Liveness (heartbeat) is the ONLY signal allowed to trigger a recovery
      // kill+respawn (Req #4). A present-but-stale file is unambiguous — the
      // daemon's main thread is provably wedged, so it kills regardless of
      // this tick's probe outcome. A missing/unreadable file is ambiguous on
      // its own (fresh boot race, permissions, ...), so it only counts as
      // stale when corroborated by this tick's failing probe; a missing file
      // alongside a successful probe is a fail-safe no-kill (Req #8).
      let heartbeatState;
      try {
        const heartbeat = (readHeartbeat || defaultReadHeartbeat)();
        heartbeatState = heartbeat && typeof heartbeat.then === 'function' ? await heartbeat : heartbeat;
      } catch (err) {
        heartbeatState = { ok: false, code: 'error', message: err?.message };
      }

      let stale = false;
      let killReason = null;
      if (heartbeatState && heartbeatState.ok) {
        lastHeartbeatAgeMs = Number.isFinite(heartbeatState.ageMs) ? heartbeatState.ageMs : null;
        if (lastHeartbeatAgeMs != null && lastHeartbeatAgeMs > livenessStaleMs) {
          stale = true;
          killReason = 'heartbeat_stale';
        } else {
          markChildReady();
        }
      } else if (result.ok) {
        lastHeartbeatAgeMs = null;
        if (!warnedMissingHeartbeatOnce) {
          warnedMissingHeartbeatOnce = true;
          console.warn(`[memda] liveness heartbeat file is missing/unreadable (${heartbeatState?.code || 'unknown'}) but the MCP probe is healthy — not killing.`);
        }
      } else {
        lastHeartbeatAgeMs = null;
        stale = true;
        killReason = 'heartbeat_missing_probe_failing';
      }

      const withinWakeGrace = nowFn() < livenessWakeGraceUntilMs;
      if (stale && options.allowRecovery !== false && !withinWakeGrace) {
        lastKillReason = killReason;
        return recoverFromMcpReadinessFailure();
      }

      return result;
    })().finally(() => {
      mcpReadinessCheckPromise = null;
    });
    return mcpReadinessCheckPromise;
  }

  async function getNativeDependencyStatus({ force = false } = {}) {
    const now = Date.now();
    if (!force && lastNativeHealth && now - lastNativeHealthAt < nativeCheckIntervalMs) {
      return lastNativeHealth;
    }
    try {
      lastNativeHealth = await nativeDeps.check({
        memdaDir: memdaDir(),
        // Real node, not the bundle clone — this check execs `node -e` on an interval, so a
        // bundle path here is a recurring novel exec for the EDR. See lib/real-node.js.
        nodePath: resolveRealNode(),
      });
    } catch (err) {
      lastNativeHealth = {
        ok: false,
        code: 'native_dependency_check_failed',
        message: err.message || String(err),
        error: { message: err.message || String(err) },
      };
    }
    lastNativeHealthAt = now;
    return lastNativeHealth;
  }

  async function ensureNativeDependenciesReady(source, { allowRebuild = true } = {}) {
    let health = await getNativeDependencyStatus({ force: true });
    if (health.ok) {
      lastStartError = null;
      return { ok: true, health };
    }

    if (allowRebuild && nativeDeps.shouldRebuild(health)) {
      let rebuild = null;
      try {
        rebuild = await nativeDeps.rebuild({
          memdaDir: memdaDir(),
          nodePath: resolveRealNode(),
        });
      } catch (err) {
        rebuild = {
          ok: false,
          code: 'native_dependency_rebuild_failed',
          message: err.message || String(err),
        };
      }
      health = {
        ...(await getNativeDependencyStatus({ force: true })),
        rebuild_attempted: true,
        rebuild,
      };
    }

    if (!health.ok) {
      lastStartError = _nativeErrorPayload(health);
      try {
        telemetry.track('memda_native_dependency_failed', {
          source: source || 'unknown',
          code: health.code || 'unknown',
          message: String(health.message || '').slice(0, 240),
          node: health.node || {},
          rebuild_attempted: !!health.rebuild_attempted,
          rebuild_ok: !!health.rebuild?.ok,
        });
      } catch { /* expected: best-effort telemetry; a track() failure must never block returning the native-dependency failure */ }
      return { ok: false, health };
    }

    lastStartError = null;
    return { ok: true, health };
  }

  // "why won't it start" passthrough for the services-status UI. Reads the
  // daemon's own boot-failure.json (writer, packages/agent/lib/boot-preflight.js)
  // ONLY when it's fresh and the daemon is not currently running/ready — a
  // stale report from a since-recovered daemon must never haunt the status
  // endpoint. Cached briefly so a busy status-poll loop doesn't re-stat the
  // file on every tick.
  const BOOT_FAILURE_STATUS_FRESH_MS = 10 * 60 * 1000;
  const BOOT_FAILURE_STATUS_CACHE_MS = 10 * 1000;
  let _bootFailureStatusCache = { at: 0, running: null, value: null };

  function bootFailureForStatus(base) {
    const runningReady = !!(base.running && lastMcpReady && lastMcpReady.ok !== false);
    const now = Date.now();
    if (
      _bootFailureStatusCache.running === runningReady
      && now - _bootFailureStatusCache.at < BOOT_FAILURE_STATUS_CACHE_MS
    ) {
      return _bootFailureStatusCache.value;
    }
    let value = null;
    try {
      if (!runningReady) {
        const bootFailure = readBootFailureFn(memdaLiveDataDir());
        if (bootFailure) {
          const atMs = Date.parse(bootFailure.at);
          if (Number.isFinite(atMs) && now - atMs <= BOOT_FAILURE_STATUS_FRESH_MS) {
            const missingNames = Array.isArray(bootFailure.missing)
              ? bootFailure.missing.map((m) => m && m.name).filter(Boolean)
              : [];
            value = {
              cause: bootFailure.cause || null,
              code: bootFailure.code != null ? bootFailure.code : null,
              missing: missingNames,
              at: bootFailure.at || null,
            };
          }
        }
      }
    } catch { /* expected: best-effort boot-failure-for-status read; degrades to null */ }
    _bootFailureStatusCache = { at: now, running: runningReady, value };
    return value;
  }

  // additive snake_case echo of the current deps/native verdict, and (when present) the fresh
  // boot-failure report, for MCP-not-ready 503 bodies from apiRestart/apiStart — so a
  // caller reading the restart/start response directly learns WHY without a second
  // /healthz round-trip. Field names mirror the /healthz wrapper's existing
  // native_dependency / boot_failure snake_case convention (see server.js's
  // memdaStatus construction). Additive only — never removes/renames an existing field.
  function _restartApiDiagnosticFields(health) {
    const out = { native_dependency: health || lastNativeHealth || null };
    const bf = bootFailureForStatus({ running: false });
    if (bf) out.boot_failure = bf;
    return out;
  }

  async function statusWithDiagnostics(base, { checkNative = false } = {}) {
    let nativeDependency = lastNativeHealth;
    if (checkNative) nativeDependency = await getNativeDependencyStatus({ force: false });
    // Self-heal a stale MCP-not-ready verdict. A startup probe can time out before a
    // large brain finishes booting (e.g. the first daily-backup VACUUM), leaving a
    // sticky false "MCP never became ready" even though the daemon is now serving. If
    // the process is running but the last verdict is not-ok, re-probe (throttled) — a
    // successful mcpReadyProbeOnce() clears it; a failed probe leaves the verdict intact.
    if (base.running && base.pid && (!lastMcpReady || lastMcpReady.ok === false)) {
      const now = Date.now();
      if (now - lastSelfHealProbeAt >= mcpReadySelfHealIntervalMs) {
        lastSelfHealProbeAt = now;
        // trackCounters:false — a status read must never mutate
        // consecutiveMcpFailures/degradedSince (see runMcpReadinessCheck()).
        try { await runMcpReadinessCheck({ pid: base.pid, source: 'watchdog', allowRecovery: false, trackCounters: false }); } catch { /* expected: best-effort diagnostic-only status refresh (trackCounters:false); a probe failure must never affect the readiness/liveness decision already made this tick */ }
      }
    }
    const stoppedNativeFailure = nativeDependency && nativeDependency.ok === false ? nativeDependency : null;
    const effectiveError = base.running ? null : (lastStartError || (stoppedNativeFailure ? _nativeErrorPayload(stoppedNativeFailure) : null));
    const timing = base.running && base.pid ? await processTiming(base.pid) : {};
    return {
      ...base,
      ...timing,
      code: effectiveError ? effectiveError.code : null,
      error: effectiveError ? effectiveError.message : null,
      nativeDependency: nativeDependency || null,
      lastStartError: lastStartError || null,
      mcpReady: lastMcpReady || null,
      // (#6): top-level (not just nested under mcpMonitor) so
      // memda-repair.js's classify() — which reads the plain status object
      // returned by getStatus(), not the mcpMonitor sub-snapshot — can
      // actually reach it end-to-end.
      foregroundLedgerError: healthzReadings.ledgerError,
      // top-level (mirrors foregroundLedgerError above) so
      // memda-repair.js's classify() can read it straight off the plain
      // status object getStatus() returns.
      externalStops: externalStopsRing.snapshot(nowFn()),
      last_boot_adoption: lastBootAdoption, // what bootStart() decided about a daemon found running (adopt / build-changed restart)
      // { ctm, memda } when a respawn ran ahead of this CTM's pair protocol, else
      // null. Survives the snapshot cache (it is part of the status object, not a separate read).
      pair_protocol_skew: pairProtocolSkew,
      mcpMonitor: mcpMonitorSnapshot(base.pid),
      artifactAuthority: artifactAuthorityRegistry.snapshot(),
      // null unless a FRESH boot-failure.json exists and
      // the daemon is not running/ready — see bootFailureForStatus() above.
      bootFailure: bootFailureForStatus(base),
    };
  }

  async function processTiming(pid) {
    const now = Date.now();
    if (pid === childPid && childStartedAtMs) {
      return {
        uptime: Math.max(0, Math.floor((now - childStartedAtMs) / 1000)),
        startedAt: new Date(childStartedAtMs).toISOString(),
      };
    }
    if (typeof processOps.getProcessUptime !== 'function') return {};
    try {
      return await pidFacts.resolveTiming(pid, now, () => processOps.getProcessUptime(pid));
    } catch {
      return {};
    }
  }

  function waitForPortFree() {
    return new Promise((resolve) => {
      let waited = 0;
      const poll = () => {
        const sock = net.createConnection({ port: memdaPort, host: '127.0.0.1' }, () => {
          sock.destroy();
          waited += 200;
          if (waited >= 3000) return resolve();
          setTimeout(poll, 200);
        });
        sock.on('error', () => { sock.destroy(); resolve(); });
        sock.setTimeout(500, () => { sock.destroy(); resolve(); });
      };
      poll();
    });
  }

  // (kill authority): a same-title process is only ever signalled
  // when it's OURS — spawned by this supervisor (ppid===myPid) or reparented
  // to init after a crash (ppid===1). Never by title alone; never myPid.
  // pids an orphan is re-parented to ({1} on macOS; + the systemd --user subreaper on Linux).
  const orphanParentSet = () => (typeof processOps.orphanParentPids === 'function' ? processOps.orphanParentPids() : orphanParentPids());
  async function collectManagedPids() {
    const myPid = processOps.pid || process.pid;
    const pidSet = new Set();
    if (childPid) pidSet.add(childPid);

    let rows;
    try {
      rows = processOps.listPidsWithPpid ? await processOps.listPidsWithPpid() : await listPidsWithPpid();
    } catch { /* expected: a failed ps snapshot falls through to the malformed-output branch below (rows stays undefined -> !Array.isArray) */ }

    if (!Array.isArray(rows)) {
      console.warn('[memda] kill-authority: ps snapshot failed — signalling own child only');
      // (win32): win32 has no `ps`, so THIS is its normal path, not a corner — and `{childPid}` alone left everything below the child to taskkill's /T walk. Ask the seam for the whole tree (POSIX: the same pids back, unchanged —).
      for (const p of await (processOps.treeStopTargets?.([...pidSet, adoptedPid].filter((v) => v != null), { platform: processOps.platform || process.platform }) ?? [])) pidSet.add(Number(p));
      for (const p of [...pidSet]) {
        try { processOps.kill(p, 0); } catch { pidSet.delete(p); }
      }
      return pidSet;
    }

    const titles = new Set(processTitles());
    const byPid = indexRowsByPid(rows);
    const orphanParents = orphanParentSet();
    const owned = (row) => isOwnedRow(row, { titles, myPid, orphanParents });
    const skippedByPid = new Map();

    let savedPid = null;
    try {
      savedPid = parseInt(fs.readFileSync(pidFile(), 'utf8').trim(), 10);
    } catch { /* expected: pidfile missing/unreadable/malformed falls back to no saved pid */ }
    if (savedPid && savedPid !== myPid) {
      const row = byPid.get(savedPid);
      if (owned(row)) pidSet.add(savedPid);
      else if (row) skippedByPid.set(row.pid, row);
    }

    for (const row of rows) {
      if (!row || row.pid === myPid || !titles.has(row.command)) continue;
      if (owned(row)) pidSet.add(row.pid);
      else skippedByPid.set(row.pid, row);
    }

    const listenerPidLists = await Promise.all(processTitles().map(title =>
      (processOps.findListeningPidsByExactCommand ? processOps.findListeningPidsByExactCommand(memdaPort, title) : [])
    ));
    for (const p of listenerPidLists.flat()) {
      if (!p || p === myPid) continue;
      const row = byPid.get(p);
      if (owned(row)) pidSet.add(p);
      else if (row) skippedByPid.set(row.pid, row);
    }

    if (skippedByPid.size > 0) logSkippedForeignPids([...skippedByPid.values()]);

    for (const p of [...pidSet]) {
      try { processOps.kill(p, 0); } catch { pidSet.delete(p); }
    }
    return pidSet;
  }

  // boot-time orphan reap. A hard CTM crash (or a pre-P1 SIGKILL race)
  // can leave the memda daemon and/or its forked workers alive with ppid==1,
  // pinning the brain DB's WAL indefinitely — nothing else ever reaps them.
  // Runs before every spawnMemda() call (see below) so it self-heals at the
  // next natural spawn point rather than needing its own scheduler.
  //
  // Candidate signature EXTENDS collectManagedPids()'s existing discovery:
  // a candidate matches an exact instance-tag-scoped process title (the
  // reparented main daemon) OR invokes a script under this instance's
  // resolved memda root (a reparented forked worker) — see
  // commandInvokesScriptUnderRoot() for the path-boundary/script-shape rules.
  // Both signatures are inherently scoped to THIS instance (sibling worktrees
  // have different titles/roots): never touch another instance's orphans,
  // NEVER kill by name alone.
  async function reapOrphanMemdaProcesses(source) {
    if (!orphanReapEnabled()) {
      lastOrphanReapResult = { ok: true, skipped: 'disabled' };
      return lastOrphanReapResult;
    }

    const myPid = processOps.pid || process.pid;
    const rootMarker = path.resolve(memdaDir());
    const titles = new Set(processTitles());
    const orphanParents = orphanParentSet();
    const gatewaySurviveOn = String(process.env['MEMDA_MCP_GATEWAY_SURVIVE'] ?? '') !== '0';
    // adoptedPid included as defense-in-depth (B11): an adopted daemon has
    // ppid==1 and matches the instance signature — never casually reap it while
    // the supervisor is actively monitoring it (don't rely on spawnMemda()
    // callers always killing/superseding it first).
    const excluded = new Set([myPid, childPid, adoptedPid].filter((pid) => pid != null));

    let rows;
    try {
      rows = processOps.listPidsWithPpid ? await processOps.listPidsWithPpid() : await listPidsWithPpid();
    } catch (err) {
      console.warn(`[memda] orphan reap: ps snapshot failed (${err?.message || err}) - skipping pass`);
      lastOrphanReapResult = { ok: false, skipped: 'ps_failed' };
      return lastOrphanReapResult;
    }
    if (!Array.isArray(rows)) {
      console.warn('[memda] orphan reap: malformed ps output - skipping pass');
      lastOrphanReapResult = { ok: false, skipped: 'malformed' };
      return lastOrphanReapResult;
    }

    const candidates = [];
    for (const row of rows) {
      try {
        if (!row) continue;
        const pid = Number(row.pid);
        const ppid = Number(row.ppid);
        const command = String(row.command || '');
        if (!Number.isInteger(pid) || pid <= 1) continue;
        if (excluded.has(pid)) continue;
        if (!Number.isInteger(ppid) || !orphanParents.has(ppid)) continue;
        if (!(titles.has(command) || commandInvokesScriptUnderRoot(command, rootMarker))) continue;
        // the gateway worker deliberately outlives its parent for adoption under this
        // flag (default ON); reaping it can beat the new daemon's adopt probe and black
        // out the gateway. Flag OFF: reaped as before.
        if (gatewaySurviveOn && /workers[\\/]mcp-gateway-process\.js(\s|$)/.test(command)) continue;
        candidates.push({ pid, command });
      } catch { /* expected: one malformed row must never abort the whole pass */ }
    }

    if (candidates.length === 0) {
      lastOrphanReapResult = { ok: true, reaped: 0, pids: [] };
      return lastOrphanReapResult;
    }

    for (const { pid, command } of candidates) {
      try {
        processOps.kill(pid, 'SIGTERM');
        console.log(`[memda] orphan reap: SIGTERM ${pid} (${command}) [source=${source || 'unknown'}]`);
      } catch { /* expected: best-effort SIGTERM; ESRCH (already exited) and EPERM are both fine outcomes for a best-effort orphan reap pass */ }
    }
    const pids = candidates.map((c) => c.pid);
    const commandByPid = new Map(candidates.map((c) => [c.pid, c.command]));
    orphansReapedTotal += pids.length;
    lastOrphanReapAt = nowFn();

    // Async wait, not blocking the monitor or the spawn that triggered this
    // pass (see the fire-and-forget call in spawnMemda() below) — only
    // survivors of the grace period get escalated to SIGKILL.
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, orphanReapGraceMs);
      timer.unref?.();
    });

    // Pid-reuse hardening: a pid can be recycled by the OS during the 3s
    // grace window (the original orphan exits and something unrelated gets
    // the same pid before we re-check). Re-snapshot and only escalate to
    // SIGKILL if the survivor pid's command STILL matches what we originally
    // signaled. If the re-snapshot itself fails, fail conservative and fall
    // back to a plain liveness check (matches the "when in doubt, don't
    // over-trust a bare pid" spirit above) rather than skipping the SIGKILL
    // ladder entirely, since a real stuck orphan must still get reaped.
    let freshCommandByPid = null;
    try {
      const freshRows = processOps.listPidsWithPpid ? await processOps.listPidsWithPpid() : await listPidsWithPpid();
      // A failed/EMPTY snapshot is NOT trustworthy: listPidsWithPpid() now
      // returns null (never a bare []) for a ps failure or a zero-row table,
      // but an injected processOps may still hand back []. Treating [] as
      // authoritative would make every surviving pid look "vanished" and
      // silently suppress the SIGKILL rung exactly when the box is degraded.
      if (Array.isArray(freshRows) && freshRows.length > 0) {
        const built = new Map();
        for (const row of freshRows) {
          try {
            const freshPid = Number(row?.pid);
            if (Number.isInteger(freshPid)) built.set(freshPid, String(row.command || ''));
          } catch { /* expected: one garbage row must not poison the whole map */ }
        }
        freshCommandByPid = built;
      }
    } catch { /* expected: freshCommandByPid stays null - fall back to a plain liveness check below */ }

    for (const pid of pids) {
      try {
        processOps.kill(pid, 0); // still alive?
        if (freshCommandByPid && freshCommandByPid.get(pid) !== commandByPid.get(pid)) {
          // Pid vanished from the fresh snapshot (already reaped elsewhere)
          // or was recycled by something else with a different command —
          // never escalate to SIGKILL in either case.
          continue;
        }
        processOps.kill(pid, 'SIGKILL');
        console.log(`[memda] orphan reap: SIGKILL ${pid} - still alive after ${orphanReapGraceMs}ms grace`);
      } catch { /* expected: already gone - SIGTERM alone was enough */ }
    }

    lastOrphanReapResult = { ok: true, reaped: pids.length, pids };
    return lastOrphanReapResult;
  }

  function isAlive(pid) {
    if (!pid || pid === (processOps.pid || process.pid)) return false;
    try {
      processOps.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  // POSIX keeps the exact pid signal it has always sent (these ids come from ps, not from a fork of ours); win32 has no signal, so the seam's tree stop is the stop there.
  const platform = processOps.platform || process.platform;
  const killTreeSeam = (pid, signal) => (supportsGracefulSignal({ platform }) || typeof processOps.killTree !== 'function' ? processOps.kill(pid, signal) : processOps.killTree(pid, { signal, platform, force: signal === 'SIGKILL' })); // win32's first step is a graceful `taskkill /T`; `/F` rides the caller's existing escalation. G20 (native): killAll's two steps below REPORT their stop -- one line per pid naming the method the seam returned (`taskkill`, or `pid` when taskkill was refused -- packages/shared/platform/process-tree.js:63-105) -- and a failed stop WARNS rather than vanishing into an empty catch; inlined, not factored into helpers, because this frozen file must not grow a line.
  const requestShutdownSeam = (child) => (typeof processOps.requestShutdown === 'function' && child ? processOps.requestShutdown(child, { platform }) : false);

  // waitMs bounds how long killAll() polls for the SIGTERM'd pids to
  // actually exit before escalating to SIGKILL. The short 2000ms default is
  // ONLY for presumed-wedged/stale processes (bootStart's pre-spawn cleanup,
  // recoverFromMcpReadinessFailure); every healthy-child path
  // (stopForProcessExit, apiStop, apiRestart, restartQuiet) passes the much
  // longer childExitWaitMs so a memda mid-drain has room to exit cleanly
  // instead of being SIGKILLed out from under itself.
  async function killAll(waitMs = 2000) {
    invalidateStatusSnapshot();
    artifactAuthorityRegistry.clear('memda_stopping');
    // A DISABLED supervisor with no child and no adopted daemon owns NO process, so it must not
    // read the ps table or probe lsof for candidates it would never signal (teardown on a
    // MEMDA_DISABLED box can spawn uninterruptible lsof probes). The
    // condition is deliberately NOT bare isDisabled(): the setting can flip AFTER a child was
    // spawned or a daemon adopted, and that process is still ours to reap below.
    if (isDisabled() && !childPid && !adoptedPid) return waitForPortFree();
    const pidSet = await collectManagedPids();
    if (pidSet.size === 0) return waitForPortFree();

    for (const p of pidSet) {
      deliberateExitPids.add(p); // this kill is ours — its exit is not a crash
      // on win32 ask the daemon we forked first (the IPC request), then the seam's stop; POSIX sends only today's SIGTERM.
      if (!supportsGracefulSignal({ platform }) && child && Number(child.pid) === Number(p)) requestShutdownSeam(child);
      try { const stopped = killTreeSeam(p, 'SIGTERM'); console.log(`[memda-supervisor] killAll SIGTERM pid=${p} method=${(stopped && stopped.method) || (supportsGracefulSignal({ platform }) ? 'signal' : 'tree')}${stopped && stopped.code ? ` code=${stopped.code}` : ''}`); } catch (error) { console.warn(`[memda-supervisor] killAll SIGTERM pid=${p} failed: ${(error && (error.code || error.message)) || 'unknown'}`); }
    }

    let waited = 0;
    while (waited < waitMs) {
      await new Promise(resolve => setTimeout(resolve, waited === 0 ? 50 : 100));
      waited += waited === 0 ? 50 : 100;
      const alive = [];
      for (const p of pidSet) {
        try { processOps.kill(p, 0); alive.push(p); } catch { /* expected: kill(pid, 0) throwing IS the liveness probe outcome (process gone); alive.push is simply skipped */ }
      }
      if (alive.length === 0) {
        child = null;
        childPid = null;
        return waitForPortFree();
      }
    }

    for (const p of pidSet) {
      try { const stopped = killTreeSeam(p, 'SIGKILL'); console.log(`[memda-supervisor] killAll SIGKILL pid=${p} method=${(stopped && stopped.method) || (supportsGracefulSignal({ platform }) ? 'signal' : 'tree')}${stopped && stopped.code ? ` code=${stopped.code}` : ''}`); } catch (error) { console.warn(`[memda-supervisor] killAll SIGKILL pid=${p} failed: ${(error && (error.code || error.message)) || 'unknown'}`); }
    }
    child = null;
    childPid = null;
    return waitForPortFree();
  }

  async function stopForProcessExit(reason = 'process-exit') {
    // (Req #3 ordering): the intentional-stop flag is set BEFORE the
    // kill signal goes out below, so a concurrent crash-exit handler
    // observing the child's death mid-kill never schedules an S2 backoff
    // restart for a deliberate process-exit stop.
    intentionallyStopped = true;
    stopGeneration += 1;
    clearRestartTimer();
    stopMcpReadinessMonitor();
    appendLifecycleEvent('api_stop', { pid: childPid, trigger: reason || 'process_exit' });
    try { telemetry.track('memda_stop_for_process_exit', { reason, port: memdaPort }); } catch { /* expected: best-effort telemetry; a track() failure must never block the process-exit stop path */ }
    // use the long process-exit wait budget (not killAll()'s 2000ms
    // admin-action default) so the child's own graceful drain has room to
    // finish before SIGKILL.
    return killAll(childExitWaitMs);
  }

  // backoff-forever restart policy -----------------------------------

  // Marks the currently-spawned child as having been observed alive/serving
  // at least once. Idempotent per spawn (spawnMemda() resets it to null) —
  // only the FIRST ready signal after a spawn matters, because the streak
  // reset check (below) only needs "how long has this child now been up",
  // not continuous health. Called from three places: a successful MCP
  // readiness probe (waitForMcpReady/mcpReadyProbeOnce) and a fresh
  // (non-stale) heartbeat tick in runMcpReadinessCheck() — either signal is
  // sufficient per Req #2 ("MCP ready or liveness fresh").
  function onChildReady(listener) { // one call per !ready -> ready edge; returns an unsubscribe.
    childReadyListeners.add(listener);
    return () => childReadyListeners.delete(listener);
  }
  function markChildReady() {
    if (childBecameReadyAt == null) {
      childBecameReadyAt = nowFn();
      appendLifecycleEvent('ready', { pid: childPid });
      for (const listener of childReadyListeners) { // one throwing listener is reported, never fatal to readiness.
        try { listener(); } catch (err) { console.error(`[memda-supervisor] onChildReady listener failed: ${String((err && err.message) || err)}`); }
      }
    }
  }

  // Full-jitter exponential backoff (AWS/K8s CrashLoopBackOff shape), with a
  // deterministic floor for the very first restart of a streak so a lone
  // crash still recovers quickly instead of possibly jittering down near 0ms:
  //   range(streak) = min(restartBackoffCapMs, restartBackoffBaseMs * 2^(streak-1))
  //   delay(1)      = range(1)                     == restartBackoffBaseMs, always
  //   delay(streak) = restartRng() * range(streak)  for streak >= 2
  // With restartRng() pinned to 1 (tests), delay(streak) == range(streak)
  // exactly, giving the documented sequence 5s,10s,20s,40s,80s,160s,300s,300s…
  // for streak 1..8 with the default 5000/300000 base/cap. Retried FOREVER —
  // there is no streak ceiling that stops restarting, only the cap on delay.
  function computeBackoffDelayMs(streak) {
    const exponent = Math.min(32, Math.max(0, streak - 1));
    const rangeMs = Math.min(restartBackoffCapMs, restartBackoffBaseMs * Math.pow(2, exponent));
    if (streak <= 1) return rangeMs;
    const raw = typeof restartRng === 'function' ? restartRng() : Math.random();
    const jitter = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 1;
    return Math.round(jitter * rangeMs);
  }

  // records one deps-classified failure for manifestHash at
  // atMs, prunes entries outside depsFailureLatchWindowMs (mirrors
  // restartsLastHour's filter-on-read pattern), and returns the resulting
  // count for that hash.
  function recordAndCountDepsFailures(manifestHash, atMs) {
    const key = manifestHash || 'unknown';
    const prior = depsFailureTimestamps.get(key) || [];
    const kept = prior.filter((t) => atMs - t < depsFailureLatchWindowMs);
    kept.push(atMs);
    depsFailureTimestamps.set(key, kept);
    return kept.length;
  }

  function clearRestartTimer() {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    nextRestartAtMs = null;
    currentBackoffMs = null;
  }

  // Schedules the one-and-only pending "come back from backoff" restart.
  // Always used instead of respawning synchronously from a crash so that
  // (a) there is always exactly one timer in flight while the child is dead
  // and not intentionally stopped (the invariant this whole module
  // maintains), and (b) status/incident surfacing (next_restart_at,
  // restart_backoff_ms, memda_restart_backoff) has one place to update.
  function scheduleRestart(delayMs, source) {
    clearRestartTimer();
    currentBackoffMs = delayMs;
    nextRestartAtMs = nowFn() + delayMs;
    // Req #6: once backoff is 60s+ the supervisor isn't "just retrying" any
    // more, it's crash-looping — surface it so memda-repair.js's watchdog
    // classify() raises a user-visible incident instead of staying silent
    // the way the old rate-limited MCP-recovery giveup branch did. Cleared
    // automatically the instant the scheduled spawnMemda() actually runs
    // (spawnMemda sets lastStartError = null on every spawn).
    // Exempt-code self-restarts (75/9) are deliberate, not
    // a crash loop — never incident-worthy regardless of delay (relevant if
    // MEMDA_RESTART_BACKOFF_BASE_MS is configured at/above the threshold).
    // external_signal restarts are explicitly excluded too — they
    // always schedule at restartBackoffBaseMs (never grow), so this can never
    // actually trigger for them today, but the exclusion is made explicit so
    // it stays true if that ever changes.
    if (delayMs >= RESTART_BACKOFF_INCIDENT_THRESHOLD_MS && source !== 'exempt_restart' && source !== 'external_signal') {
      lastStartError = {
        ok: false,
        code: 'memda_restart_backoff',
        message: `Memda is crash-looping (streak ${crashStreak}) — retrying in ${Math.round(delayMs / 1000)}s.`,
      };
    }
    restartTimer = setTimeout(() => {
      restartTimer = null;
      nextRestartAtMs = null;
      currentBackoffMs = null;
      if (intentionallyStopped || isDisabled()) return;
      // spawnMemda() can throw synchronously
      // (e.g. spawnProcess() itself throws). This runs inside a bare
      // setTimeout callback, not a promise chain — an uncaught throw here
      // would be a process-level uncaughtException and could take down CTM
      // itself. Never let a Memda spawn failure escape: treat it exactly
      // like a crash (bump the streak so a persistently broken spawn
      // converges to the backoff cap instead of hot-looping) and reschedule.
      try {
        const newPid = spawnMemda(source);
        console.log(`[memda] Restarted (PID ${newPid}) after ${delayMs}ms backoff (source=${source})`);
      } catch (err) {
        console.error(`[memda] Restart attempt (source=${source}) failed to spawn: ${err?.message || err}`);
        lastStartError = {
          ok: false,
          code: err?.code || 'memda_spawn_failed',
          message: err?.message || String(err),
        };
        childBecameReadyAt = null;
        crashStreak += 1;
        const nextDelayMs = computeBackoffDelayMs(crashStreak);
        appendLifecycleEvent('exit', { trigger: 'spawn_failed', restart_n: crashStreak });
        try {
          telemetry.track('memda_spawn_failed', {
            source, code: err?.code || '', crash_streak: crashStreak, backoff_ms: nextDelayMs,
          });
        } catch { /* expected: best-effort telemetry; a track() failure must never block scheduling the restart */ }
        scheduleRestart(nextDelayMs, source);
      }
    }, delayMs);
    restartTimer.unref?.();
  }

  // (B11): the adopted-daemon equivalent of spawnMemda()'s
  // handleChildFailure() below — same crash-streak/backoff bookkeeping, but
  // for a pid we never forked (no child.on('exit') is possible for it, so
  // the monitor tick's own isAlive(adoptedPid) poll in runMcpReadinessCheck()
  // is what calls this). We don't know an exit code/signal for it (only that
  // kill(pid,0) now throws ESRCH), so it's always treated as an ordinary,
  // non-exempt crash.
  function handleAdoptedExit(pid) {
    if (adoptedPid !== pid) return; // already handled, or superseded by a newer adoption/spawn
    adoptedPid = null;
    artifactAuthorityRegistry.clear('memda_adopted_exit');
    if (intentionallyStopped || isDisabled()) return;

    const exitAt = nowFn();
    const readySinceMs = childBecameReadyAt;
    childBecameReadyAt = null;
    if (readySinceMs != null && exitAt - readySinceMs >= restartStreakResetMs) {
      crashStreak = 1;
    } else {
      crashStreak += 1;
    }
    const delayMs = computeBackoffDelayMs(crashStreak);
    console.log(`[memda] Adopted process ${pid} is no longer alive (ESRCH) - crash streak ${crashStreak}, retrying in ${delayMs}ms...`);
    appendLifecycleEvent('exit', { pid, trigger: 'adopted_exit', restart_n: crashStreak });
    try {
      telemetry.track('memda_exit', {
        pid, code: null, signal: null, source: 'adopted_exit', crash_streak: crashStreak, backoff_ms: delayMs,
      });
    } catch { /* expected: best-effort telemetry; a track() failure must never block scheduling the restart for an adopted-process exit */ }
    scheduleRestart(delayMs, 'auto-restart');
  }

  // the exec the daemon runs as — pure + synchronous, so it answers identically
  // whether the daemon was spawned by us or adopted from a pid file. The FDA hint must name
  // the real exec on both paths (see memdaExecPath in the returned object).
  function resolveMemdaExec() {
    // Spawn from the Memda .app bundle's node exec when present so the daemon shows
    // its icon + name in macOS Activity Monitor (the bundle's node is an ABI-matched
    // clone created by create-memda). Falls back to process.execPath otherwise.
    let memdaExec = process.execPath;
    if (process.platform === 'darwin') {
      const bundleRoot = process.env.MEMDA_BUNDLE_DIR || path.join(os.homedir(), '.memda', 'bundles');
      const bundleExec = path.join(bundleRoot, 'Memda.app', 'Contents', 'MacOS', 'Memda');
      try { if (fs.existsSync(bundleExec)) memdaExec = bundleExec; } catch { /* expected: best-effort bundled-binary probe; any fs error leaves memdaExec at its already-resolved default */ }
    }
    return memdaExec;
  }

  function spawnMemda(source) {
    // a respawn is NEVER refused on a pair-protocol skew — a Memda that is
    // down fails EVERY memory read on this machine, which is strictly worse than the one route the
    // skew breaks. The mismatch is made visible instead (one journal line + the status field). The
    // initial boot spawn is exempt: bootStart's adoption/replacement IS the event that converges the
    // pair, and /api/restart/memda is the path that does hold the refusal (lib/api/worktrees.js).
    if (source !== 'boot' && Number.isSafeInteger(bootPairProtocol) && bootPairProtocol > 0) {
      const disk = readPairProtocol();
      if (disk.ok && disk.version > bootPairProtocol) {
        pairProtocolSkew = { ctm: bootPairProtocol, memda: disk.version };
        appendLifecycleEvent('pair_protocol_skew', { ctm: bootPairProtocol, memda: disk.version });
      }
    }
    // (B11): a real spawn always supersedes/ends any adopted-daemon
    // tracking — childPid (set below) takes over as the sole supervision
    // signal via its own exit-watcher.
    adoptedPid = null; clearRestartTimer(); // a spawn retires every pending restart, or it fires into the new child
    artifactAuthorityRegistry.clear('memda_starting');
    // fire-and-forget orphan reap before every real spawn. Never
    // awaited here - spawnMemda() is a synchronous choke point every caller
    // in this module relies on, and the SIGTERM->3s grace->SIGKILL ladder is
    // inherently async (see reapOrphanMemdaProcesses). Errors are already
    // handled inside that function; this .catch is a last-resort backstop so
    // a rejection can never surface as an unhandled rejection.
    reapOrphanMemdaProcesses(source).catch((err) => {
      console.error(`[memda] orphan reap pass failed: ${err?.message || err}`);
    });

    const dir = memdaDir();
    const agentScript = path.join(dir, 'agent.js');
    // instance-scoped crash log (a single shared crash.log would
    // interleave dev + primary output). Same tag as
    // the heartbeat/lifecycle-journal file so all three line up by instance.
    // Resolved before the try so maybeHandleDepsFailure() reads the SAME path (a try-scoped const was out of scope there).
    const resolvedCrashLogPath = resolveCrashLogPath({ crashLogPath, realHomeSafe: isRealHomeSafe(), instanceTag, memdaPort, configDir });
    let stderrTarget = 'ignore';
    let crashLogFd = null;
    try {
      const crashLogDir = path.dirname(resolvedCrashLogPath);
      fs.mkdirSync(crashLogDir, { recursive: true });
      rotateBoundedLog(resolvedCrashLogPath, { maxBytes: Number(process.env.MEMDA_CRASH_LOG_MAX_BYTES) || 4 * 1024 * 1024, maxFiles: Number(process.env.MEMDA_CRASH_LOG_MAX_FILES) || 4 });
      crashLogFd = fs.openSync(resolvedCrashLogPath, 'a');
      stderrTarget = crashLogFd;
    } catch (error) {
      // REPORT (never a silent catch): the OSS parity sandbox refuses this open, so Memda's stderr used to vanish silently; stderrTarget keeps its 'ignore' default and the spawn below still proceeds.
      console.warn(`[memda-supervisor] crash log unavailable at ${resolvedCrashLogPath}: ${error?.code || 'UNKNOWN'} ${error?.message || error}; Memda stderr is not captured`);
      try { telemetry.track('memda_crash_log_unavailable', { port: memdaPort, code: error?.code || 'UNKNOWN' }); } catch { /* expected: best-effort telemetry; a track() failure must never block the spawn that already proceeded */ }
    }

    const childEnv = {
      ...process.env,
      CTM_PORT: String(ctmPort),
      CTM_API_BASE_URL: `http://127.0.0.1:${ctmPort}`,
      MEMDA_PORT: String(memdaPort),
      MEMDA_INSTANCE_TAG: instanceTag,
      MEMDA_PROCESS_ROLE: 'memda-daemon',
      // pass the EXACT path this supervisor
      // just wrote/will write to, rather than making the daemon
      // independently re-derive it from MEMDA_INSTANCE_TAG + its own
      // (potentially different) notion of "am I primary". Structural
      // write/read coherence — see packages/agent/lib/lifecycle-journal.js, which
      // now prefers this env var over its own homedir-based derivation.
      MEMDA_LIFECYCLE_JOURNAL_PATH: lifecycleJournalFilePath(),
    };
    // pass the EXACT live-data dir this supervisor resolves so
    // the daemon's defaultLiveDataDir(process.env) (packages/agent/lib/boot-preflight.js)
    // and this supervisor's memdaLiveDataDir() write/read the SAME
    // memda-shutdown-reason.json — structural coherence for primary AND
    // dev/test instances, same reasoning as MEMDA_LIFECYCLE_JOURNAL_PATH
    // above. Never overrides an already-set value (e.g. a caller/test that
    // deliberately pins MEMDA_LIVE_DATA_DIR on process.env).
    if (!childEnv.MEMDA_LIVE_DATA_DIR) childEnv.MEMDA_LIVE_DATA_DIR = memdaLiveDataDir();
    const rootDir = path.resolve(ctmDir, '..');
    if (!hasExplicitDiagnosticsFlag(childEnv) && isSourceCheckout(rootDir)) {
      // Source/dev checkouts should surface Memda loop diagnostics after a
      // normal primary restart. Packaged/create-memda installs do not ship a
      // .git checkout, so they remain quiet unless the user opts in explicitly.
      childEnv.MEMDA_RUNTIME_DIAGNOSTICS = '1';
      childEnv.MEMDA_DIAGNOSTICS_SOURCE = 'source-checkout';
    }
    delete childEnv.CTM_PROCESS_ROLE;
    if (memdaToken) childEnv.MEMDA_API_TOKEN = memdaToken;

    // one resolution shared with memdaExecPath() below, so the spawn and the
    // FDA hint can never name different execs.
    const memdaExec = resolveMemdaExec();

    let nextChild;
    try {
      nextChild = spawnProcess(
        memdaExec,
        [agentScript],
        {
          cwd: dir,
          detached: true,
          // route stdout to the SAME crash-log fd as stderr — a
          // deps-incomplete boot-preflight failure (see
          // packages/agent/lib/boot-preflight.js) logs its "dependencies incomplete"
          // line via console.error (stderr), but plenty of other early-boot
          // diagnostics (e.g. a bare `require()` throw before the crash
          // handlers install) can land on stdout instead. Nothing else about
          // the crash log changes — rotation already exists (rotateBoundedLog
          // above), this just widens what it captures.
          stdio: ['ignore', stderrTarget, stderrTarget],
          env: childEnv,
          argv0: processTitle(),
        }
      );
      // stamp an ISO-timestamp header at the top of THIS child's
      // section of the (now instance-scoped) crash log, so stderr text below
      // it can be attributed to a specific pid/spawn during a post-mortem —
      // the crash text itself is written by the child, not us.
      if (crashLogFd != null) {
        try {
          fs.writeSync(crashLogFd, `\n=== ${new Date(nowFn()).toISOString()} pid=${nextChild.pid} tag=${instanceTag || memdaPort} source=${source || 'unknown'} ===\n`);
        } catch { /* expected: best-effort crash-log timestamp write; never allowed to block or fail the spawn it annotates */ }
      }
    } finally {
      if (crashLogFd != null) {
        try { fs.closeSync(crashLogFd); } catch { /* expected: best-effort fd close; a double-close/already-invalid fd must never throw out of the shutdown/finally path */ }
      }
    }
    nextChild.unref();

    child = nextChild;
    childPid = nextChild.pid;
    // Only a successfully spawned child supersedes a pending failure. If
    // spawnProcess throws, the older pipeline still owns recovery and must
    // remain able to schedule its replacement.
    childFailureAuthorityGeneration += 1;
    pendingChildFailure = null;
    childStartedAtMs = Date.now();
    gatewayReadyLogged = false; // one gateway_ready row per spawn
    childBecameReadyAt = null;
    mcpGeneration += 1;
    consecutiveMcpFailures = 0;
    degradedSince = null;
    lastHeartbeatAgeMs = null;
    warnedMissingHeartbeatOnce = false;
    lastMcpReady = {
      ok: false,
      code: 'memda_mcp_starting',
      message: 'Memda MCP readiness is pending.',
      pid: childPid,
      source: source || 'unknown',
      generation: mcpGeneration,
      elapsedMs: 0,
    };
    lastStartError = null;
    ensureMcpReadinessMonitor();
    try {
      fs.writeFileSync(pidFile(), String(nextChild.pid));
    } catch (error) {
      errorSink.report('supervision:pidfile-write', error);
    }
    try { telemetry.track('memda_spawn', { pid: nextChild.pid, port: memdaPort, source: source || 'unknown' }); } catch { /* expected: best-effort telemetry; a track() failure must never block the spawn that already succeeded */ }
    appendLifecycleEvent('spawn', { pid: nextChild.pid, trigger: source || 'unknown' });
    // every RE-spawn (excl. Boot) is recorded, exempt
    // (75/9) restarts tagged `exempt: true` — restartsLastHour() stays
    // non-exempt-only; exemptRestartsLastHour()/ storm see both.
    if (source !== 'boot') {
      const restartAt = nowFn(); restartAccounting.record(restartAt, source, source === 'exempt_restart'); maybeRaiseRestartStormIncident(restartAt);
    }

    const myPid = nextChild.pid;

    // Handles BOTH `exit` (the process ran and then
    // died) and `error` (the OS-level spawn itself failed — e.g. ENOENT/EACCES
    // resolved asynchronously on the executable) with the SAME crash-streak/
    // backoff bookkeeping. Before this, NOTHING listened for `error` at all —
    // an EventEmitter throws when `error` is emitted with zero listeners,
    // which would have taken down the whole CTM process on a bad spawn.
    // Guarded by `childPid === myPid` so whichever event fires first "claims"
    // the failure exactly once — Node can emit `error`, `exit`, or both for a
    // failed spawn depending on platform/failure mode.
    function handleChildFailure({ code = null, signal = null, spawnError = null } = {}) {
      // the child is gone — drop any cached status that still says running:true.
      // Invalidate BEFORE the pid guard below: a duplicate/late exit event for an older pid is
      // still an exit, and the cached snapshot is stale either way.
      invalidateStatusSnapshot();
      if (childPid !== myPid) return;
      const failureAuthorityGeneration = childFailureAuthorityGeneration;
      artifactAuthorityRegistry.clear('memda_exit');
      child = null;
      childPid = null;
      // snapshot before childStartedAtMs is cleared below — needed to
      // compute uptime_s for the exit lifecycle-journal line.
      const startedAtMs = childStartedAtMs;
      childStartedAtMs = null;

      // This exact exit was caused by our own kill — a recovery kill's SIGTERM, or any pid
      // killAll() signalled — never a crash, never counted toward crashStreak
      // (Req #3). Scoped to this one pid, and consumed here, so it can't accidentally suppress
      // a LATER, genuinely unexpected exit of a future child.
      const wasRecoveryExit = recoveryExitPid === myPid || deliberateExitPids.delete(myPid);
      if (wasRecoveryExit) recoveryExitPid = null;
      if (intentionallyStopped || wasRecoveryExit) return;

      const exitAt = nowFn();
      const readySinceMs = childBecameReadyAt;
      childBecameReadyAt = null;
      const uptimeS = startedAtMs != null ? Math.max(0, Math.round((exitAt - startedAtMs) / 1000)) : null;

      if (spawnError) {
        lastStartError = {
          ok: false,
          code: spawnError.code || 'memda_spawn_error',
          message: spawnError.message || String(spawnError),
        };
        console.error(`[memda] Process ${myPid} failed to spawn/run: ${spawnError.message || spawnError}`);
        try {
          telemetry.track('memda_spawn_error', {
            pid: myPid, code: spawnError.code || '', message: String(spawnError.message || spawnError).slice(0, 240),
          });
        } catch { /* expected: best-effort telemetry; a track() failure must never block surfacing the already-logged spawn error */ }
      }

      if (!spawnError && EXEMPT_EXIT_CODES.has(code)) {
        // Deliberate self-restart — never touches crashStreak (Req #4).
        // exemptStreak now grows the delay (was flat forever).
        exemptExitCount += 1;
        exemptStreak = (readySinceMs != null && exitAt - readySinceMs >= restartStreakResetMs) ? 1 : exemptStreak + 1;
        const exemptDelayMs = computeBackoffDelayMs(exemptStreak);
        console.log(`[memda] Process ${myPid} exited with self-restart code ${code} (deliberate, not counted as a crash) - exempt streak ${exemptStreak}, restarting in ${exemptDelayMs}ms...`);
        appendLifecycleEvent('exit', { pid: myPid, exit_code: code, signal, uptime_s: uptimeS, trigger: 'exempt_restart', exit_kind: 'exempt_restart', restart_n: exemptStreak });
        try { telemetry.track('memda_exit', { pid: myPid, code, signal, source: 'exempt_restart', exempt_exit_count: exemptExitCount, exempt_streak: exemptStreak, backoff_ms: exemptDelayMs }); } catch { /* expected: best-effort telemetry; a track() failure must never block the already-scheduled exempt restart */ }
        scheduleRestart(exemptDelayMs, 'exempt_restart');
        return;
      }

      // exit classification for everything that reaches here —
      // spawn_failed/exempt_restart already handled+returned above, so this
      // decides only external_signal vs crash (classifyExit()'s own
      // priority order makes that safe: a spawnError or exempt code would
      // already have short-circuited before this line ever runs).
      // shutdownReason is a ONE-SHOT read (readShutdownReason() unlinks the
      // file on any hit/stale/other-pid outcome) — reading it here, exactly
      // once per exit, is required.
      const shutdownReason = readShutdownReason(memdaLiveDataDir(), { pid: myPid, nowMs: exitAt });
      const exitKind = classifyExit({ code, signal, spawnError, shutdownReason, exemptExitCodes: EXEMPT_EXIT_CODES });

      if (exitKind === 'external_signal') {
        // an external SIGTERM/SIGINT is not a crash — never touch
        // crashStreak/lastStartError, never enter the deps-repair pipeline.
        // Always restarts at the base delay (no streak growth).
        const signalName = signal || shutdownReason?.signal || 'unknown';
        console.log(`[memda] Process ${myPid} exited after external ${signalName} (uptime ${uptimeS}s) — not a crash; restarting in ${restartBackoffBaseMs}ms`);
        appendLifecycleEvent('exit', {
          pid: myPid, exit_code: code, signal, uptime_s: uptimeS,
          exit_kind: 'external_signal', signal_received: signalName, restart_n: crashStreak,
          trigger: 'external_signal',
        });
        try {
          telemetry.track('memda_external_stop', { pid: myPid, signal: signalName, uptime_s: uptimeS });
        } catch { /* expected: best-effort telemetry; a track() failure must never block the already-scheduled restart */ }
        externalStopsRing.record(exitAt, { signal: signalName, pid: myPid });
        scheduleRestart(restartBackoffBaseMs, 'external_signal');
        return;
      }

      // (Req #2)/ shared "normal crash" tail — schedules a
      // backoff restart with the ordinary crash-streak math. Used both by
      // the fallthrough below (non-deps crash — behavior byte-identical to
      // and by the deps-classified path once it has decided a
      // repair attempt isn't (yet) warranted (marker exists / install
      // failed / not yet latched — see maybeHandleDepsFailure below).
      function proceedWithCrashBackoff(extraLogSuffix = '') {
        // (Req #2): the streak resets if this child had been ready long
        // enough before it died — a fresh crash after a long healthy run isn't
        // part of the same crash loop. Otherwise it's one more in the streak.
        if (readySinceMs != null && exitAt - readySinceMs >= restartStreakResetMs) {
          crashStreak = 1;
        } else {
          crashStreak += 1;
        }

        const delayMs = computeBackoffDelayMs(crashStreak);
        if (!spawnError) {
          console.log(`[memda] Process ${myPid} exited (code=${code}, signal=${signal}) - crash streak ${crashStreak}, retrying in ${delayMs}ms...${extraLogSuffix}`);
        }
        appendLifecycleEvent('exit', {
          pid: myPid, exit_code: code, signal, uptime_s: uptimeS, restart_n: crashStreak,
          trigger: spawnError ? 'spawn_failed' : 'crash',
          exit_kind: spawnError ? 'spawn_failed' : 'crash',
        });
        try {
          telemetry.track('memda_exit', {
            pid: myPid, code, signal, source: spawnError ? 'spawn_error' : 'auto-restart', crash_streak: crashStreak, backoff_ms: delayMs,
          });
        } catch { /* expected: best-effort telemetry; a track() failure must never block the already-scheduled auto-restart */ }
        scheduleRestart(delayMs, 'auto-restart');
      }

      // deps-incomplete classification + one-shot guarded repair.
      // Returns true iff it CLAIMED this failure for async handling (a
      // deps_incomplete verdict with repair enabled) — in that case the
      // async pipeline below decides the eventual restart/latch, and this
      // function must NOT also run the normal crash-backoff tail. Returns
      // false for every non-deps failure — byte-identical to.
      async function maybeHandleDepsFailure() {
        if (spawnError) return false;
        if (!depsRepairEnabled()) return false;

        let crashLogTail = '';
        try {
          crashLogTail = await readCrashLogTail(resolvedCrashLogPath);
        } catch { /* expected: best-effort crash-log read for classification; a read failure just means no 'Cannot find module' signal is available */ }

        let bootFailure = null;
        try {
          bootFailure = await readBootFailureFn(memdaLiveDataDir());
        } catch { /* expected: best-effort boot-failure read; treated the same as "no boot-failure report" */ }

        if (childFailureAuthorityGeneration !== failureAuthorityGeneration) return true;

        const classification = classifyChildFailureFn({ exitCode: code, crashLogTail, bootFailure, now: exitAt });
        if (classification.kind !== 'deps_incomplete') return false;

        let manifestHash = (bootFailure && bootFailure.manifestHash) || null;
        if (!manifestHash && depsDoctorCheckDeps) {
          try {
            manifestHash = depsDoctorCheckDeps(dir).manifestHash;
          } catch { /* expected: best-effort manifestHash fallback; falls through to 'unknown' bucket below */ }
        }
        manifestHash = manifestHash || 'unknown';

        console.error(`[memda] Process ${myPid} exited (code=${code}) classified deps_incomplete (manifest ${manifestHash}${classification.missingModules.length ? `, missing: ${classification.missingModules.join(', ')}` : ''})`);

        try {
          const result = await attemptDepsRepairFn({
            memdaDir: dir,
            nodeBin: resolveRealNode(),
            manifestHash,
            liveDataDir: memdaLiveDataDir(),
            log: console,
          });
          if (childFailureAuthorityGeneration !== failureAuthorityGeneration) return true;
          if (result && result.attempted && result.ok) {
            console.log(`[memda] deps repair succeeded (manifest ${manifestHash}) — restarting Process ${myPid}'s replacement at base delay`);
            appendLifecycleEvent('exit', {
              pid: myPid, exit_code: code, signal, uptime_s: uptimeS, trigger: 'deps_repair_ok', exit_kind: exitKind, manifest_hash: manifestHash,
            });
            try { telemetry.track('memda_deps_repair', { manifest_hash: manifestHash, ok: true, attempted: true }); } catch { /* expected: best-effort telemetry; must never block the already-decided restart */ }
            // Req: "restart at BASE delay, streak untouched".
            scheduleRestart(restartBackoffBaseMs, 'deps_repair');
            return true;
          }

          if (result && !result.attempted && result.ok && result.detail === 'tree_ok') {
            // the tree verifies ok — the deps classification came from a
            // stale signal (accumulated crash-log line). This is a plain
            // crash: ordinary backoff, no deps failure counting, no latch.
            proceedWithCrashBackoff(' (deps signal stale — tree verifies ok)');
            return true;
          }

          try {
            telemetry.track('memda_deps_repair', {
              manifest_hash: manifestHash, ok: false, attempted: !!(result && result.attempted),
            });
          } catch { /* expected: best-effort telemetry; must never block the latch/backoff decision below */ }

          const failCount = recordAndCountDepsFailures(manifestHash, exitAt);
          if (failCount >= depsFailureLatchThreshold) {
            lastStartError = {
              ok: false,
              code: 'memda_deps_incomplete',
              message: `Memda cannot start: dependencies incomplete${classification.missingModules.length ? ` (${classification.missingModules.join(', ')})` : ''}. Automatic repair was attempted and did not resolve it; restarts are paused for this build until new code arrives or you start Memda manually.`,
              missingModules: classification.missingModules,
              manifestHash,
            };
            appendLifecycleEvent('exit', {
              pid: myPid, exit_code: code, signal, uptime_s: uptimeS, trigger: 'deps_latch', exit_kind: exitKind, manifest_hash: manifestHash, fail_count: failCount,
            });
            console.error(`[memda] deps-incomplete latch engaged (manifest ${manifestHash}, ${failCount} failures in ${Math.round(depsFailureLatchWindowMs / 1000)}s) — not rescheduling restarts until a manual start or new code`);
            try { telemetry.track('memda_deps_latch', { manifest_hash: manifestHash, fail_count: failCount }); } catch { /* expected: best-effort telemetry; the latch itself is already recorded via lastStartError */ }
            return true;
          }

          // Not yet latched: keep retrying with the ordinary crash backoff —
          // just without another install (the marker already blocks it).
          proceedWithCrashBackoff(` (deps-classified, manifest ${manifestHash}, ${failCount}/${depsFailureLatchThreshold} before latch)`);
          return true;
        } catch (err) {
          if (childFailureAuthorityGeneration !== failureAuthorityGeneration) return true;
          console.error(`[memda] deps repair pipeline error (manifest ${manifestHash}): ${err?.message || err}`);
          proceedWithCrashBackoff(' (deps repair pipeline threw)');
          return true;
        }
      }

      // a boot-time BRAIN_SCHEMA_AHEAD exit (agent.js main().catch, code 1,
      // "SchemaAheadError" written to the crash log) leaves /healthz unreachable,
      // so the "schema ahead" banner never renders for it. Surface it on
      // the same lastStartError surface as memda_restart_backoff.
      // reads the SAME hoisted `resolvedCrashLogPath` const the
      // deps-classification path above uses — one derivation, no second copy
      // that could drift from it.
      async function maybeSurfaceSchemaAhead() {
        if (spawnError) return;
        let tail = '';
        try { tail = await readCrashLogTail(resolvedCrashLogPath); } catch { /* expected: best-effort crash-log read; a failure here just means no schema-ahead signal is available */ }
        const match = /SchemaAheadError:.*/.exec(tail);
        if (!match) return;
        lastStartError = { ok: false, code: 'memda_schema_ahead', message: match[0].trim() };
      }

      // exit 98 = EADDRINUSE (packages/agent/agent.js) — another Memda already holds the
      // port. If that daemon is healthy and runs the disk tree, ADOPT it the way bootStart() adopts
      // a daemon left by the previous CTM, instead of respawning into the same wall forever.
      async function maybeAdoptDuplicateInstance() {
        if (spawnError || code !== 98) return false;
        const verdict = await resolveDuplicateInstanceExit({
          code, computeLocalHash: computeLocalBuildHash || (() => computeMemdaBuildHash(memdaDir())),
          probeHealth: checkForegroundLedger || defaultCheckForegroundLedger, // carries /healthz pid
        });
        if (verdict.action !== 'adopt') return false;
        if (childFailureAuthorityGeneration !== failureAuthorityGeneration) return true; // a newer spawn owns recovery
        adoptedPid = verdict.pid;
        if (!intentionallyStopped) ensureMcpReadinessMonitor();
        appendLifecycleEvent('adopt', { pid: verdict.pid, trigger: 'duplicate_instance' });
        console.log(`[memda] Process ${myPid} exited 98: adopting the daemon that owns port ${memdaPort} (pid ${verdict.pid})`);
        waitForMcpReady(verdict.pid, 'duplicate_instance').catch((err) => console.error(`[memda] Adopted duplicate-instance daemon MCP readiness check threw: ${err.message}`));
        return true;
      }

      // Evidence reads are asynchronous so child exit handling never blocks
      // CTM's event loop. The pid was claimed and cleared before this point,
      // so a later duplicate child event still cannot start a second path.
      const failurePipeline = maybeHandleDepsFailure().then(async (claimed) => {
        if (claimed || childFailureAuthorityGeneration !== failureAuthorityGeneration) return;
        if (await maybeAdoptDuplicateInstance()) return;
        await maybeSurfaceSchemaAhead();
        if (childFailureAuthorityGeneration === failureAuthorityGeneration) proceedWithCrashBackoff();
      }).catch((err) => {
        if (childFailureAuthorityGeneration !== failureAuthorityGeneration) return;
        console.error(`[memda] deps failure classification error: ${err?.message || err}`);
        proceedWithCrashBackoff(' (deps classification pipeline threw)');
      });
      pendingChildFailure = failurePipeline;
      const clearPendingFailure = () => {
        if (pendingChildFailure === failurePipeline) pendingChildFailure = null;
      };
      // Observe both outcomes directly. Using `finally()` here would create a
      // second promise that could itself reject if an unexpected failure ever
      // escaped the pipeline.
      void failurePipeline.then(clearPendingFailure, clearPendingFailure);
    }

    nextChild.on('exit', (code, signal) => handleChildFailure({ code, signal }));
    nextChild.on('error', (err) => handleChildFailure({ spawnError: err }));

    return nextChild.pid;
  }

  async function getStatus() {
    if (pendingChildFailure) await pendingChildFailure;
    // Same owns-nothing shape as killAll() above: a disabled supervisor never reads the pid file,
    // takes a whole-table snapshot, probes lsof, or adopts a daemon — it manages nothing, so the
    // honest answer is "not running, no pid". Not bare isDisabled(): an already-spawned child or
    // adopted daemon is still reported through the branches below.
    if (isDisabled() && !childPid && !adoptedPid) {
      return statusWithDiagnostics({ running: false, pid: null, pidSource: 'none' });
    }
    // expected: missing/unreadable/malformed pid file means no saved process.
    const savedPid = await fs.promises.readFile(pidFile(), 'utf8').then(raw => parseInt(raw.trim(), 10) || null, () => null);
    let stalePid = null;
    pidFacts.sweep(isAlive); // a dead pid's facts must not be reused by a same-number successor

    if (childPid && isAlive(childPid)) {
      return statusWithDiagnostics({
        running: true,
        pid: childPid,
        pidSource: 'child',
        stalePid: savedPid && savedPid !== childPid ? savedPid : null,
        repairedPidFile: savedPid !== childPid ? writePidFile(childPid, pidFile, configDir) : false,
      });
    }

    // (kill authority): adoption (pid-file OR ps-title discovery)
    // requires the SAME ownership check as collectManagedPids() — a
    // same-title pid with a foreign ppid is never adopted and never becomes
    // pidSource:'discovered'.
    const myPid = processOps.pid || process.pid;
    const titles = new Set(processTitles());

    // a live pid-file pid is proven ours by ONE `ps -p <pid>` row, never the
    // whole process table (slow on a busy host); injected processOps without listPidRow answer
    // from THEIR table, never a real ps. A null result (probe FAILED) is "not proven owned".
    if (savedPid && isAlive(savedPid)) {
      // the proof is read once and reused while the pid lives; a FAILED probe is
      // never recorded, so one flaky ps cannot make the saved pid permanently un-adoptable.
      const savedRow = await pidFacts.ownershipRow(savedPid, async () => {
        try {
          return processOps.listPidRow ? await processOps.listPidRow(savedPid) : processOps.listPidsWithPpid
            ? (await processOps.listPidsWithPpid() || []).filter((row) => row.pid === savedPid) : await listPidRow(savedPid);
        } catch { /* expected: best-effort per-pid ownership probe; a failure proves nothing, so the pid is never (wrongly) adopted */ return null; }
      });
      if (isOwnedRow(savedRow, { titles, myPid, orphanParents: orphanParentSet() })) {
        // (B11): this pid was NOT spawned by us this process lifetime —
        // adopt it into the same supervision the interval monitor gives a real
        // child (arm the monitor if it isn't already, and start tracking it so
        // a later tick's isAlive(adoptedPid) poll can detect it disappearing).
        adoptedPid = savedPid;
        if (!intentionallyStopped) ensureMcpReadinessMonitor(); // a status read must never re-arm after an intentional stop
        return statusWithDiagnostics({ running: true, pid: savedPid, pidSource: 'pid_file' });
      }
    }
    if (savedPid) stalePid = savedPid;

    // Discovery branch: the ONE consumer of the whole-table snapshot.
    let rows = null;
    try {
      rows = processOps.listPidsWithPpid ? await processOps.listPidsWithPpid() : await listPidsWithPpid();
    } catch { /* expected: best-effort ownership snapshot; a failed ps leaves rows=null (below), so nothing is (wrongly) adopted */ }
    const byPid = indexRowsByPid(Array.isArray(rows) ? rows : []);
    // A null snapshot is a FAILED probe, not "no Memda process" (nothing can be owned, so
    // only the not-running return below can see it) — report it instead of reading as empty.
    const psFailedFlag = Array.isArray(rows) ? {} : { ps_snapshot_failed: true };
    const orphanParents = orphanParentSet();
    const owned = (pid) => isOwnedRow(byPid.get(pid), { titles, myPid, orphanParents });

    let discovered = [];
    try {
      const titleRowPids = [...byPid.values()]
        .filter(row => titles.has(row.command) && owned(row.pid))
        .map(row => row.pid);
      const listenerResults = await Promise.all(processTitles().map(title =>
        (processOps.findListeningPidsByExactCommand ? processOps.findListeningPidsByExactCommand(memdaPort, title) : [])
      ));
      const listenerPids = listenerResults.flat().filter(pid => owned(pid));
      discovered = [...new Set([...titleRowPids, ...listenerPids].filter(pid => pid && isAlive(pid)))];
    } catch { /* expected: best-effort orphan-process discovery via ps/lsof probes; any failure leaves discovered=[] (its already-initialized default), never aborting the caller */ }

    if (discovered.length > 0) {
      const pid = discovered[0];
      // (B11): same adoption as the pid-file branch above.
      adoptedPid = pid;
      if (!intentionallyStopped) ensureMcpReadinessMonitor(); // same guard as the pid-file branch above
      return statusWithDiagnostics({
        running: true,
        pid,
        pidSource: 'discovered',
        stalePid,
        repairedPidFile: writePidFile(pid, pidFile, configDir),
      });
    }

    return statusWithDiagnostics({
      running: false,
      pid: null,
      pidSource: stalePid ? 'stale_pid_file' : 'none',
      stalePid,
      removedStalePidFile: stalePid ? removePidFile(pidFile) : false,
      ...psFailedFlag,
    }, { checkNative: true });
  }

  // the status GET serves this
  // snapshot instead of running kill-authority discovery (a whole-table ps) on every request.
  // A cached status is served only while it is (a) younger than one monitor interval AND
  // (b) still consistent with the process table — `!running` is trivially consistent, otherwise
  // one isAlive() syscall (kill(pid, 0), ~5 µs) must pass, so a daemon that died since the
  // snapshot is never reported as running. Anything else is ONE single-flight getStatus():
  // concurrent callers share the promise instead of each spawning their own ps.
  // KILL PATHS MUST NEVER CALL THIS — collectManagedPids/reapOrphans/stop need a fresh, whole
  // table read taken immediately before they signal.
  function invalidateStatusSnapshot() { statusSnapshot = null; statusSnapshotInFlight = null; statusSnapshotGeneration += 1; pidFacts.clear(); }

  async function getStatusSnapshot() {
    if (pendingChildFailure) return { running: false, pid: null, pidSource: null, recovering: true, snapshotAgeMs: 0 }; // never wait on the crash-recovery pipeline (npm install, up to 180 s); this answer is not cached, getStatus() still awaits it.
    const cached = statusSnapshot;
    const cacheAgeMs = cached ? Date.now() - cached.at : null;
    if (cached && cacheAgeMs < mcpMonitorIntervalMs && (!cached.status.running || isAlive(cached.status.pid))) {
      // re-compose mcpMonitor against THIS answer's pid — the cached object pinned the code report as it looked at its own tick.
      return { ...cached.status, mcpMonitor: mcpMonitorSnapshot(cached.status.pid), snapshotAgeMs: cacheAgeMs };
    }
    if (!statusSnapshotInFlight) {
      // A getStatus() that began before an invalidation (stop/start/restart/exit) must not write its
      // pre-invalidation answer back into the cache: store only if no invalidation happened since.
      const generation = statusSnapshotGeneration;
      const inFlight = getStatus().then((status) => {
        const entry = { status, at: Date.now() };
        if (generation === statusSnapshotGeneration) statusSnapshot = entry;
        return entry;
      });
      statusSnapshotInFlight = inFlight;
      // Clear the in-flight slot without turning a rejected getStatus() into an unhandled
      // rejection: the awaiter below still sees the rejection, and the next call retries.
      const clear = () => { if (statusSnapshotInFlight === inFlight) statusSnapshotInFlight = null; };
      void inFlight.then(clear, clear);
    }
    const fresh = await statusSnapshotInFlight;
    return { ...fresh.status, mcpMonitor: mcpMonitorSnapshot(fresh.status.pid), snapshotAgeMs: Date.now() - fresh.at };
  }

  function apiStop(req, res) {
    invalidateStatusSnapshot();
    intentionallyStopped = true;
    stopGeneration += 1;
    clearRestartTimer();
    stopMcpReadinessMonitor();
    appendLifecycleEvent('api_stop', { pid: childPid, trigger: 'api_stop' });
    try { telemetry.track('memda_stop', { port: memdaPort }); } catch { /* expected: best-effort telemetry; a track() failure must never block the admin stop path */ }
    // admin stop of a HEALTHY child gets the full graceful window (the
    // daemon's staged drain runs up to ~15s before its own force-exit) —
    // SIGKILL at killAll()'s 2s default mid-write is exactly the orphan/phantom
    // hazard Waves 0-2 exist to prevent. Wedged-process paths (recovery,
    // bootStart pre-spawn cleanup) intentionally keep the short default.
    killAll(childExitWaitMs).then(() => writeJson(res, 200, { ok: true, message: 'Memda stopped' }));
  }

  async function apiStart(req, res) {
    if (starting) {
      return writeJson(res, 409, { ok: false, message: 'Memda start already in progress' });
    }
    starting = true;
    intentionallyStopped = false;
    invalidateStatusSnapshot();
    appendLifecycleEvent('api_start', { pid: childPid, trigger: 'api_start' });
    // (Req #7): an explicit human-initiated start is a clean slate —
    // same as apiRestart/restartQuiet below.
    clearRestartTimer();
    crashStreak = 0; exemptStreak = 0;
    recoveryHistory = [];
    // a manual start always clears the deps-incomplete latch —
    // it must never block a MANUAL start (anti-goal). Also clears the
    // per-manifestHash failure counters so a fresh manual attempt gets the
    // full latch budget again, not a stale near-latched count.
    if (lastStartError && lastStartError.code === 'memda_deps_incomplete') {
      lastStartError = null;
    }
    depsFailureTimestamps.clear();
    try {
      if (childPid && isAlive(childPid)) {
        ensureMcpReadinessMonitor();
        const readyStatus = await mcpReadyProbeOnce({ pid: childPid, source: 'start_api_existing', timeoutMs: 2500 });
        if (readyStatus.ok) {
          return writeJson(res, 200, {
            ok: true,
            message: 'Memda is already running and MCP-ready on port ' + memdaPort,
            pid: childPid,
            nativeDependency: lastNativeHealth || null,
            mcpReady: readyStatus,
          });
        }
        return writeJson(res, 503, {
          ok: false,
          code: readyStatus.code,
          message: readyStatus.message,
          pid: childPid,
          nativeDependency: lastNativeHealth || null,
          mcpReady: readyStatus,
          ..._restartApiDiagnosticFields(lastNativeHealth),
        });
      }

      const ready = await ensureNativeDependenciesReady('start_api');
      if (!ready.ok) {
        return writeJson(res, 503, {
          ..._nativeErrorPayload(ready.health),
          ok: false,
          message: `Memda cannot start because its native dependencies are not loadable: ${ready.health.message}`,
        });
      }

      // (kill authority): a saved pid is only treated as OUR orphan
      // to kill when it passes the same ownership check collectManagedPids()/
      // getStatus() use — a same-title pid with a foreign ppid belongs to a
      // different CTM instance and must never be signalled here either.
      let orphanPid = null;
      let staleForeignPid = null;
      try {
        const saved = parseInt(fs.readFileSync(pidFile(), 'utf8').trim(), 10);
        if (saved && isAlive(saved)) {
          const myPid = processOps.pid || process.pid;
          const titles = new Set(processTitles());
          let rows = null;
          try {
            rows = processOps.listPidsWithPpid ? await processOps.listPidsWithPpid() : await listPidsWithPpid();
          } catch { /* expected: best-effort ownership snapshot; a failed ps leaves rows=null (below), so the saved pid is never (wrongly) treated as our orphan */ }
          const row = Array.isArray(rows) ? indexRowsByPid(rows).get(saved) : undefined;
          if (isOwnedRow(row, { titles, myPid, orphanParents: orphanParentSet() })) {
            orphanPid = saved;
          } else {
            staleForeignPid = saved;
            const rowDesc = row ? `ppid ${row.ppid}, "${row.command}"` : 'no matching ps row';
            console.warn(`[memda] kill-authority: pid-file pid ${saved} (${rowDesc}) is not ours — ignoring stale pid file`);
          }
        }
      } catch { /* expected: pidfile missing/unreadable/malformed falls back to orphanPid staying null, same as the already-initialized default */ }

      if (staleForeignPid) removePidFile(pidFile);

      if (orphanPid) {
        console.log(`[memda] Found orphan process on port ${memdaPort}: ${orphanPid} - killing before fresh start`);
        try { processOps.kill(orphanPid, 'SIGTERM'); } catch { /* expected: best-effort SIGTERM; ESRCH (already exited) is a normal outcome before the fresh-start proceeds */ }
        await sleep(3000);
        try {
          processOps.kill(orphanPid, 0);
          processOps.kill(orphanPid, 'SIGKILL');
        } catch { /* expected: best-effort liveness probe + SIGKILL; ESRCH at either step means the orphan is already gone, which is the desired end state */ }
        await sleep(2000);
        const pid = spawnMemda('start_api_after_orphan_kill');
        const readyStatus = await waitForMcpReady(pid, 'start_api_after_orphan_kill');
        if (readyStatus.ok) {
          return writeJson(res, 200, {
            ok: true,
            message: 'Memda started and MCP is ready on port ' + memdaPort + ' (killed orphan).',
            pid,
            nativeDependency: ready.health,
            mcpReady: readyStatus,
          });
        }
        return writeJson(res, 503, {
          ok: false,
          code: readyStatus.code,
          message: readyStatus.message,
          pid,
          nativeDependency: ready.health,
          mcpReady: readyStatus,
          ..._restartApiDiagnosticFields(ready.health),
        });
      }

      const pid = spawnMemda('start_api');
      const readyStatus = await waitForMcpReady(pid, 'start_api');
      if (readyStatus.ok) {
        return writeJson(res, 200, {
          ok: true,
          message: 'Memda started and MCP is ready on port ' + memdaPort + '.',
          pid,
          nativeDependency: ready.health,
          mcpReady: readyStatus,
        });
      }
      return writeJson(res, 503, {
        ok: false,
        code: readyStatus.code,
        message: readyStatus.message,
        pid,
        nativeDependency: ready.health,
        mcpReady: readyStatus,
        ..._restartApiDiagnosticFields(ready.health),
      });
    } catch (err) {
      lastStartError = {
        ok: false,
        code: 'memda_spawn_failed',
        message: err.message || String(err),
      };
      return writeJson(res, 500, lastStartError);
    } finally {
      starting = false;
    }
  }

  function restartQuiet() {
    invalidateStatusSnapshot();
    return ensureNativeDependenciesReady('config_change').then((ready) => {
      if (!ready.ok) {
        console.error(`[setup] Memda restart blocked: ${ready.health.message}`);
        return null;
      }
      intentionallyStopped = true;
      clearRestartTimer();
      crashStreak = 0; exemptStreak = 0;
      recoveryHistory = [];
      // healthy-child admin restart — full graceful window (see apiStop).
      return killAll(childExitWaitMs).then(() => sleep(2000)).then(() => {
        intentionallyStopped = false;
        const pid = spawnMemda('config_change');
        return waitForMcpReady(pid, 'config_change').then((readyStatus) => {
          if (readyStatus.ok) {
            console.log('[setup] Restarted Memda (PID ' + pid + ') and MCP is ready to pick up new API config');
          } else {
            console.error(`[setup] Memda restarted for config change but MCP readiness failed: ${readyStatus.message}`);
          }
          return pid;
        });
      });
    }).catch((err) => {
      intentionallyStopped = false;
      lastStartError = {
        ok: false,
        code: 'memda_restart_failed',
        message: err.message || String(err),
      };
      console.error(`[setup] Memda restart failed: ${lastStartError.message}`);
    });
  }

  // A concurrent restart joins the in-flight one (two spawns raced and one crashed) and gets its response.
  let restartInFlight = null;
  async function runRestart() {
    const _r = (status, body) => ({ status, body });
    const ready = await ensureNativeDependenciesReady('restart_api');
    if (!ready.ok) {
      return _r(503, { ..._nativeErrorPayload(ready.health), ok: false, message: `Memda cannot restart because its native dependencies are not loadable: ${ready.health.message}` });
    }
    intentionallyStopped = true;
    clearRestartTimer();
    crashStreak = 0; exemptStreak = 0;
    recoveryHistory = [];
    try {
      appendLifecycleEvent('kill', { pid: childPid, trigger: 'api_restart' });
      // healthy-child admin restart — full graceful window (see apiStop).
      await killAll(childExitWaitMs);
      intentionallyStopped = false;
      const pid = spawnMemda('restart_api');
      const readyStatus = await waitForMcpReady(pid, 'restart_api');
      if (readyStatus.ok) {
        return _r(200, { ok: true, message: 'Memda restarted and MCP is ready.', pid, nativeDependency: ready.health, mcpReady: readyStatus });
      }
      return _r(503, { ok: false, code: readyStatus.code, message: readyStatus.message, pid, nativeDependency: ready.health, mcpReady: readyStatus, ..._restartApiDiagnosticFields(ready.health) });
    } catch (err) {
      intentionallyStopped = false;
      lastStartError = {
        ok: false,
        code: 'memda_restart_failed',
        message: err.message || String(err),
      };
      return _r(500, lastStartError);
    }
  }

  async function apiRestart(req, res) {
    invalidateStatusSnapshot();
    restartInFlight = restartInFlight || runRestart().finally(() => { restartInFlight = null; });
    const { status, body } = await restartInFlight;
    return writeJson(res, status, body);
  }

  // One-shot, no-retry MCP readiness probe for external health watchdogs.
  // Unlike waitForMcpReady (which loops until a deadline), this performs a
  // single probe. A successful probe is authoritative enough to clear stale
  // startup/MCP errors left behind by an earlier timeout; otherwise service
  // status can keep reporting a dead Memda after the daemon has recovered.
  async function mcpReadyProbeOnce({ timeoutMs = 2000, source = 'watchdog', pid = childPid } = {}) {
    const probe = mcpReadyProbe || defaultMcpReadyProbe;
    const startedAt = Date.now();
    try {
      const result = await probe({
        pid,
        port: memdaPort,
        token: memdaToken,
        source,
        requestMcpJson: (message, opts = {}) => (
          (requestMcpJsonOverride || requestMcpJson)(message, { timeoutMs, ...opts })
        ),
        deadlineMs: timeoutMs,
      });
      if (result && typeof result === 'object' && result.ok === false) {
        return {
          ok: false,
          code: result.code || 'memda_mcp_ready_failed',
          message: result.message || result.error || 'Memda MCP readiness probe failed',
          elapsedMs: Date.now() - startedAt,
        };
      }
      lastMcpReady = {
        ok: true,
        code: 'ok',
        message: 'Memda MCP is ready.',
        pid,
        source,
        ...(result && typeof result === 'object' ? result : {}),
        elapsedMs: Date.now() - startedAt,
      };
      lastStartError = null;
      pairPermissionAuthority(result, pid);
      markChildReady();
      return lastMcpReady;
    } catch (err) {
      return {
        ok: false,
        code: err.code || 'memda_mcp_probe_failed',
        message: err.message || String(err),
        pid,
        source,
        elapsedMs: Date.now() - startedAt,
      };
    }
  }

  async function bootStart() {
    if (intentionallyStopped || isDisabled()) return Promise.resolve(null);
    const ready = await retryNativeCheckTimeouts(() => ensureNativeDependenciesReady('boot'), {
      delaysMs: bootNativeRetryDelaysMs, sleep: bootNativeRetrySleep || sleep, aborted: () => intentionallyStopped || isDisabled(),
    });
    if (!ready) return null;
    if (!ready.ok) {
      console.error(`[memda] Boot start blocked (${ready.health.code}): ${ready.health.message}`);
      return null;
    }
    // adopt a daemon left running by the previous CTM when its build equals the disk tree;
    // replace it once (build-changed) when not; unreachable /healthz keeps the kill + spawn below.
    const adoption = await resolveBootAdoption({
      status: await getStatus(),
      probeHealth: checkForegroundLedger || defaultCheckForegroundLedger,
      computeLocalHash: computeLocalBuildHash || (() => computeMemdaBuildHash(memdaDir())),
      now: () => new Date(nowFn()).toISOString(), sleep: bootAdoptionSleep || undefined,
    });
    lastBootAdoption = adoption.record || lastBootAdoption;
    if (adoption.action === 'adopt') {
      appendLifecycleEvent('adopt', { pid: adoption.pid, trigger: 'boot_adopt' });
      waitForMcpReady(adoption.pid, 'boot').catch((err) => console.error(`[memda] Adopted daemon MCP readiness check threw: ${err.message}`));
      return adoption.pid;
    }
    if (adoption.action === 'restart') {
      appendLifecycleEvent('kill', { pid: adoption.pid, trigger: adoption.reason });
      adoptedPid = null; // the kill below is deliberate: the monitor must not treat it as an adopted-daemon crash
    }
    await killAll();
    const pid = spawnMemda('boot');
    waitForMcpReady(pid, 'boot').then(async (readyStatus) => {
      if (readyStatus.ok) return;
      console.error(`[memda] Boot start MCP readiness failed: ${readyStatus.message}`);
      const late = readyStatus.code === 'memda_exited_before_mcp_ready' ? null : await waitForMcpReady(pid, 'boot_recovery'); // a live daemon still booting gets ONE bounded follow-up; a dead one stays failed
      if (late?.ok) console.log(`[memda] MCP ready after ${readyStatus.elapsedMs + late.elapsedMs}ms (boot)`); // never end the log on a failure that resolved itself
    }).catch((err) => console.error(`[memda] Boot start MCP readiness check threw: ${err.message}`));
    return pid;
  }

  return {
    apiRestart,
    apiStart,
    apiStop,
    bootStart,
    // the resolved (env-read, clamped) wait budget stopForProcessExit()
    // uses — exposed so callers (server.js's exit net) can size their own
    // last-resort safety-net timer comfortably above it instead of guessing.
    childExitWaitMs,
    getStatus,
    // the status-GET snapshot. NEVER call this from a kill path.
    getStatusSnapshot,
    getNativeDependencyStatus,
    isIntentionallyStopped: () => intentionallyStopped,
    killAll,
    mcpReadyProbeOnce,
    onChildReady,
    runMcpReadinessCheck,
    reapOrphans: reapOrphanMemdaProcesses,
    restartQuiet,
    stopMcpReadinessMonitor,
    stopForProcessExit,
    spawnMemda,
    // the exec identity an FDA grant must name (pure; no spawn required).
    memdaExecPath: resolveMemdaExec,
    waitForMcpReady,
  };
}

// ONE lifecycle owner. WithLifecycleQueue is applied INNERMOST of the two factory
// wrappers so withRestartSettled() still captures the queued restartQuiet chain.
module.exports = { createMemdaSupervisor: (opts) => require('./memda-restart-settled').withRestartSettled(require('./memda-lifecycle-queue').withLifecycleQueue(createMemdaSupervisor(opts))), rotateBoundedLog, classifyExit, resolveCrashLogPath, parsePsWithPpid, psSnapshotRows, PS_SNAPSHOT_MAX_BUFFER };
